// The low quarter. Work in projected pixels (32 per tile axis) measured
// along the bank and out to sea. Only the faces drop below the walk plane.
// The Harbor faces SW, the smiths' quay faces SE, so mirror the plan, never
// the lighting. The tide line stops short of the fairway on both banks.
import { ART_RAMPS } from '../../config/artPalette.js';
import { hasCivicMasonry } from './CivicMasonry.js';
import { StaticPropSprite, lineOcclusionColumns } from './StaticPropDrawables.js';
import { drawWallLantern } from './VillageWall.js';

function ramp(name) {
    return ART_RAMPS[name].map(hex => {
        const rgb = parseInt(hex.slice(1), 16);
        return new Uint32Array(Uint8Array.of(rgb >> 16, rgb >> 8, rgb, 255).buffer)[0];
    });
}
const stone = ramp('ashlar'), grey = ramp('plazaCool'), sand = ramp('sand'), soot = ramp('cinder');
const iron = ramp('slate'), oak = ramp('timber'), grain = ramp('dirt'), brass = ramp('trimGold');
const leaves = ramp('foliage'), limestone = ramp('plaza');
const tide = ramp('tideline'), jade = ramp('shallowWater'), deep = ramp('deepWater');
const SW = 1, SE = -1;
const galleries = [
    { id: 'harbor', face: SW, start: 784, edge: 732, span: 80 },
    { id: 'strand', face: SE, start: 1110, edge: 1056, span: 88 },
];

function salt(x, y) {
    const n = Math.imul(x * 71 + y * 193, 0x45d9f3b);
    return (n ^ (n >>> 14)) & 255;
}

// Each small sheet is blitted once into the terrain cache. Use a transparent
// backing so the gaps between piles still show the moving water underneath.
function sheet(left, top, width, height) {
    const pixels = new Uint32Array(width * height);
    function dot(x, y, color) {
        const i = x - left, j = y - top;
        if (i >= 0 && j >= 0 && i < width && j < height) pixels[j * width + i] = color;
    }
    function draw(ctx) {
        const canvas = document.createElement('canvas');
        canvas.width = width;
        canvas.height = height;
        const target = canvas.getContext('2d');
        const image = target.createImageData(width, height);
        image.data.set(new Uint8ClampedArray(pixels.buffer));
        target.putImageData(image, 0, 0);
        ctx.drawImage(canvas, left, top);
        canvas.width = canvas.height = 0;
    }
    return { dot, pixels, left, top, width, height, draw };
}

// Project whole horizontal pairs on the flat. A brass and basalt wave
// runs along the loading edge of the two yards.
function flags(p, face, start, end, back, edge, yard = false) {
    for (let d = back; d < edge; d++) {
        const row = d >> 3, size = [14, 20, 16, 18][row & 3];
        for (let s = start + (d & 1); s < end; s += 2) {
            const x = (s - d) * face, y = (s + d) >> 1;
            const joint = (s + 7 * row) % size;
            const wear = salt(Math.floor((s + 7 * row) / size), row);
            const border = Math.min(s - start, end - 1 - s, d - back, edge - 1 - d);
            const course = edge - d;
            const cinder = yard && border > 7 && course > 18;
            const rock = cinder ? soot : wear % 5 < 2 ? limestone : grey;
            let color = rock[wear < 42 ? 2 : wear > 185 ? 4 : 3];
            if (joint < 2 || !(d & 7)) color = rock[cinder ? 2 : 1];
            else if ((d & 7) === 1 && wear > 58) color = cinder ? soot[4] : stone[7];
            if (border < 6) color = border === 0 || border === 5 ? stone[3] : stone[6];
            if (course >= 9 && course <= 16) {
                const wave = Math.abs(s % 24 - 12) >> 1;
                color = course === 9 || course === 16 ? grey[1] : course === 10 + wave ? sand[2] : grey[2];
            }
            if (course < 7) color = course === 1 ? stone[8] : s % 14 < 2 ? stone[4] : stone[7];
            if (border > 7 && course > 16 && joint > 3 && wear < 35 && (d & 7) === 5) color = rock[3];
            p.dot(x, y, color);
            p.dot(x + face, y, color);
        }
    }
}

// Masonry drops in five courses. A recessed barrel vault has a six-pixel
// return, a salt-darkened spring line, and alternate open and gated sluices.
function vault(u, z, r, face, grate) {
    const rise = Math.max(0, 23 - z);
    const dist = Math.sqrt(u * u + rise * rise) - r;
    if (dist > 5 || z < 4) return null;
    if (dist >= 0) {
        const key = Math.abs(u) < 3 && z < 14;
        const seam = rise ? (Math.floor(Math.atan2(u, rise) * 19 + 59) % 7 === 0) : z === 27;
        if (dist > 4 || seam && !key) return stone[2];
        if (key) return z === 5 ? sand[4] : sand[2];
        if (z === 23) return stone[8];
        return stone[(face === SW ? 6 : 5) + (u * face > 0 ? 1 : -1)];
    }
    if (dist > -1) return stone[1];
    const side = Math.abs(u + 5) > r;
    if (z >= 27) {
        if (side) return tide[1];
        // The reflected key and blue light follow the water, not the skew
        // of the arch. Light breaks up as it reaches the mouth.
        const streak = z + (u >> 1);
        if (z > 29 && Math.abs(u) < r - 5 && streak % 5 === 1) return jade[0];
        return deep[z < 30 ? 0 : 1];
    }
    if (side) return z === 23 ? stone[3] : z > 24 ? iron[2] : stone[2];
    if (grate && (z === 21 || (u + 18) % 6 < 2)) {
        return z === 21 || (u + 18) % 6 === 0 ? iron[2] : stone[1];
    }
    return dist > -4 && u > -5 ? iron[1] : z < 20 ? stone[1] : iron[0];
}

function wall(p, face, s, d, width, height, radius = 0, grate = false) {
    for (let i = 0; i < width; i++) {
        const x = face * (s + i - d), y = (s + i + d) >> 1;
        const stain = salt(x >> 2, d);
        for (let z = 0; z < height; z++) {
            const row = Math.floor((z + 2) / 6);
            const block = i + 7 * row, joint = block % 15 === 0 || (z + 2) % 6 === 0;
            const tone = (face === SW ? 6 : 4) - (salt(Math.floor(block / 15), row) < 80 ? 1 : 0);
            let color = stone[joint ? tone - 1 : tone];
            if (z < 4) color = z === 0 ? stone[8] : z === 1 ? stone[5] : stone[2];
            if (z >= 4 && z < 6 + stain % 9 && i % 14 < 2) color = stone[tone - 1];
            if (z > 3 && z >= height - 8 - (stain % 6)) color = stone[joint ? 2 : 3];
            if (z >= height - 4 - (stain % 3)) color = tide[stain > 192 ? 3 : z === height - 1 ? 0 : 1];
            if (radius) color = vault(i - width / 2, z, radius, face, grate) ?? color;
            p.dot(x, y + z, color);
        }
        // A few short horizontal caustics, deliberately off the stone grid.
        if (salt(x >> 3, s) < 114 && height >= 30) {
            p.dot(x, ((y + height + 1) & ~3) + 3, deep[1]);
            if (i % 7 < 4) p.dot(x, ((y + height + 1) & ~3) + 4, jade[1]);
        }
    }
}

// Rusted iron rings in the nose of the cutwaters.
function mooring(p, x, y) {
    const ring = ['..###..', '.#o.o#.', 'o#...##', '##...##', '.#...#.', '.#o###.', '..###..'];
    for (let j = 0; j < ring.length; j++) {
        for (let i = 0; i < 7; i++) {
            if (ring[j][i] === '.') continue;
            p.dot(x + i - 3, y + j + 1, stone[2]);
            p.dot(x + i - 3, y + j, ring[j][i] === 'o' ? grey[4] : iron[0]);
        }
    }
    for (let j = 0; j < 4; j++) {
        p.dot(x, y + j - 2, brass[0]);
        p.dot(x - 1, y + j - 3, iron[0]);
    }
}

// Saltwort growing from a cracked joint, with long trailing stems in the
// lee of the corner. Leave the other cutwaters bare.
function saltwort(p, x, y, length) {
    for (let j = 0; j < length; j++) {
        const n = salt(x, j);
        const tip = x + (n % (j < 5 ? 10 : 5)) - 2;
        for (let i = -1; i <= 2; i++) {
            p.dot(tip + i, y + j + 2, leaves[0]);
            p.dot(tip + i, y + j + 1, leaves[1]);
            p.dot(tip + i, y + j, leaves[i <= 0 ? 3 : 2]);
        }
        if (n < 128) p.dot(tip, y + j - 1, leaves[4]);
    }
}

function buttress(p, face, s, d) {
    wall(p, -face, d, s + 6, 8, 34);
    wall(p, face, s - 6, d + 8, 12, 34);
    for (let i = -6; i < 6; i++) {
        for (let j = 0; j <= 8; j++) {
            const x = (s + i - d - j) * face, y = ((s + i + d + j) >> 1) - 2;
            p.dot(x, y, i === -6 ? stone[4] : stone[7]);
            p.dot(x, y + 1, j === 8 ? stone[8] : stone[6]);
        }
        const x = (s + i - d - 8) * face, y = (s + i + d + 8) >> 1;
        for (const z of [3, 22]) {
            p.dot(x, y + z, stone[7]);
            p.dot(x, y + z + 1, stone[2]);
        }
    }
    mooring(p, (s - d - 8) * face, ((s + d) >> 1) + 14);
}

function arcade(p, face, start, edge, bays) {
    let s = start;
    for (const [width, radius, grate] of bays) {
        wall(p, face, s, edge, width, 34, radius, grate);
        s += width;
    }
    buttress(p, face, start, edge);
    for (const [width] of bays) {
        start += width;
        buttress(p, face, start, edge);
    }
}

// The slip stairs descend into the water, outside the walkable yard. The
// last two treads turn green. Worn grooves leave the ends of each lip intact.
function slip(p, s, d) {
    for (let step = 0; step < 7; step++) {
        const edge = d + step * 5;
        // The exposed cheek at the outer end of each tread.
        for (let j = 0; j < 5; j++) {
            const x = edge + j - s - 52, y = (edge + j + s + 52) >> 1;
            for (let z = step * 3; z < 34; z++) {
                p.dot(x, y + z, z > 29 ? tide[1] : z % 6 ? stone[5] : stone[3]);
            }
        }
        for (let i = 0; i < 52; i++) {
            const x = edge - s - i, y = ((edge + s + i) >> 1) + step * 3;
            const side = i < 5 || i >= 47;
            const seam = (i + 5 * step) % 17 === 0;
            const worn = Math.abs(i - 24) < 12 && salt(i >> 2, step) < 112;
            for (let j = 0; j < 5; j++) {
                const color = step === 6 ? tide[3] : side || seam ? stone[4] : stone[worn ? 6 : 7];
                p.dot(x + j, y + (j >> 1), color);
                p.dot(x + j, y + (j >> 1) + 1, color);
            }
            for (let z = 0; z <= 3; z++) {
                let color = z === 0 ? stone[worn ? 6 : 8] : seam || z === 3 ? stone[2] : stone[4];
                if (side) color = z === 0 ? sand[2] : stone[3];
                if (step >= 5) color = z === 0 ? grey[3] : tide[step === 5 ? 2 : 1];
                p.dot(x + 5, y + 2 + z, color);
            }
        }
    }
}

function gallery(p, { face, start, edge, span }) {
    for (let i = 0; i < span; i++) {
        const x = face * (start + i - edge), y = (start + i + edge) >> 1;
        const post = i % (span / 2);
        const brace = Math.min(post, span / 2 - post);
        // Knee braces and a waling timber tying the piles together.
        if (brace < 16) {
            const top = 20 - brace;
            for (let z = top; z <= top + 4; z++) {
                p.dot(x, y + z, z === top + 4 ? oak[0] : oak[2]);
            }
        }
        for (let z = 0; z < 8; z++) {
            p.dot(x, y + z, z === 7 || z === 3 ? oak[0] : z === 1 ? oak[3] : oak[1]);
        }
        for (let j = 0; j < 36; j++) {
            const board = i >> 3, mark = i & 7;
            let color = grain[salt(board, edge) < 100 ? 2 : 3];
            if (mark === 0) color = oak[1];
            else if (mark === 1 || j === 0) color = sand[1];
            else if (mark === 4 && salt(j >> 3, board) < 100) color = oak[3];
            else if (mark === 6 && (j === 4 || j === 31)) color = iron[0];
            p.dot(x + face * j, y - ((j + 1) >> 1) - 1, color);
            p.dot(x + face * j, y - ((j + 1) >> 1), color);
        }
    }
    for (const offset of [0, span / 2, span]) {
        const x = face * (start + offset - edge), y = (start + offset + edge) >> 1;
        for (let i = -4; i <= 4; i++) {
            for (let z = 0; z < 31; z++) {
                let color = i === -3 ? oak[3] : i < 0 ? oak[2] : oak[1];
                if (z === 4 || z === 17 || z === 18) color = i === -2 ? iron[3] : iron[0];
                if (z > 24) color = tide[i < 0 ? 2 : 1];
                if (Math.abs(i) === 4) color = oak[0];
                p.dot(x + i, y + z, color);
            }
            p.dot(x + i - 2, y + 31, deep[1]);
            if (i < 2) p.dot(x + i + 1, y + 32, jade[2]);
        }
    }
}

function harbor(p) {
    flags(p, SW, 646, 864, 662, 718);
    // A low return at the gangway, dropping to the full wall on the wet side.
    wall(p, SE, 662, 864, 26, 8);
    wall(p, SE, 688, 864, 30, 30);
    arcade(p, SW, 646, 718, [[46, 13, true], [50, 14], [42, 11]]);
    wall(p, SW, 784, 718, 80, 25, 16);
    gallery(p, galleries[0]);
    saltwort(p, -73, 679, 12);
    saltwort(p, 16, 726, 17);
    saltwort(p, 167, 775, 9);
}

function forge(p) {
    // The long face steps out twice with the shoreline. Leave the firewood
    // and bellows on their original land tiles at the middle bend.
    flags(p, SE, 842, 948, 926, 964);
    flags(p, SE, 948, 1008, 926, 980);
    flags(p, SE, 1008, 1110, 950, 1010);
    flags(p, SE, 1110, 1198, 970, 1036);
    arcade(p, SE, 842, 964, [[54, 15], [52, 14, true]]);
    wall(p, SE, 948, 980, 60, 34);
    slip(p, 952, 976);
    arcade(p, SE, 1008, 1010, [[46, 12], [56, 15, true]]);
    wall(p, SE, 1110, 1036, 88, 18);
    gallery(p, galleries[1]);
    saltwort(p, 77, 927, 10);
    saltwort(p, 7, 1006, 14);
}

// A brass compass set flush in the weigh court. Four long points, four
// shorter ones, a broad border of wedge stones and a chipped outer fillet.
function weighCourt(p) {
    flags(p, SW, 702, 916, 1148, 1220, true);
    flags(p, SE, 948, 1000, 808, 926, true);
    for (let i = -48; i <= 48; i++) for (let j = -24; j <= 24; j++) {
        const a = j + i / 2, b = j - i / 2;
        const r = Math.round(Math.hypot(a, b));
        if (r > 34) continue;
        const u = Math.max(Math.abs(a), Math.abs(b)), v = Math.min(Math.abs(a), Math.abs(b));
        const ray = u + v * 4 <= 25 || 2 * (u - v) + v < 14;
        const light = (a * b < 0) !== (Math.abs(a) > Math.abs(b));
        let color = ray ? (light ? sand[2] : brass[0]) : grey[1];
        if (r < 5) color = r === 4 ? stone[2] : brass[1];
        if (r > 25) {
            const seam = Math.floor(Math.atan2(b, a) * 12 + 48) % 4 === 0;
            color = r === 27 || r === 33 ? sand[2] : seam ? grey[1] : grey[3];
        }
        p.dot(i - 384, j + 992, color);
    }
}

export function tidalQuarterSteps(registry, blit) {
    if (!hasCivicMasonry(registry)) return [];
    return [
        () => { const p = sheet(-100, 640, 320, 200); harbor(p); blit(p); },
        () => { const p = sheet(-240, 864, 416, 304); forge(p); blit(p); },
        () => { const p = sheet(-528, 864, 528, 208); weighCourt(p); blit(p); },
    ];
}

// A low double hawser between iron-bound uprights. Only these silhouettes
// rise above the walk plane. The centre standard carries a bracket light.
function rail(ctx, x, y, face, half) {
    const rect = (dx, dy, w, h, color) => {
        ctx.fillStyle = color;
        ctx.fillRect(x + dx, y + dy, w, h);
    };
    const { ashlar, timber, slate, sand, dirt } = ART_RAMPS;
    for (let i = -half; i < half; i++) {
        const t = Math.abs(i) / half;
        const sag = Math.round(20 * t * (1 - t));
        const dy = ((face * i) >> 1) + sag;
        rect(i, dy - 14, 1, 3, timber[0]);
        rect(i, dy - 14, 1, 1, i % 3 ? sand[2] : dirt[2]);
        rect(i, dy - 8, 1, 2, timber[0]);
        rect(i, dy - 8, 1, 1, dirt[3]);
    }
    for (const i of [-half, 0, half]) {
        const foot = (face * i) >> 1;
        const h = i === 0 ? 32 : 19;
        rect(i - 4, foot - h, 9, h + 2, timber[0]);
        rect(i - 3, foot - h + 1, 7, h, timber[1]);
        rect(i - 3, foot - h + 1, 3, h, timber[3]);
        rect(i - 3, foot - h, 7, 2, sand[2]);
        for (const k of [h - 4, 4]) {
            rect(i - 4, foot - k, 9, 3, slate[0]);
            rect(i - 3, foot - k, 4, 1, slate[3]);
            rect(i + 1, foot - k + 1, 1, 1, ashlar[6]);
        }
        for (let j = 0; j < 3; j++) {
            rect(i - 5, foot - 12 + j * 2, 11, 2, timber[2]);
            rect(i - 4, foot - 12 + j * 2, 7, 1, sand[1]);
        }
    }
}

export function buildTidalRails(registry, lampsLit) {
    if (!hasCivicMasonry(registry)) return [];
    return galleries.map(({ id, face, start, edge, span }) => {
        const half = span / 2;
        const [u, v] = face === SW ? [start + half, edge] : [edge, start + half];
        const y = (u + v) / 2;
        const bounds = { left: -half - 6, right: half + 6, top: -half / 2 - 20, bottom: half / 2 + 3 };
        const lantern = (ctx, x, y, emissive) => drawWallLantern(ctx, x + 9, y - 26,
            { lit: lampsLit(), wall: 'se', reach: 9, emissive });
        const sprite = new StaticPropSprite({
            id: 'tidal.' + id, tileX: u / 32, tileY: v / 32, bounds, materialClass: 'timber',
            occlusionColumns: lineOcclusionColumns({ ...bounds, width: 12, originY: y, slope: face / 2 }),
            drawFn(ctx, x, y) {
                rail(ctx, x, y, face, half);
                lantern(ctx, x, y, false);
            },
            channels: { emissive: (ctx, x, y) => lantern(ctx, x, y, true) },
        });
        sprite.lanternFoot = { x: sprite.x + 9, y: y + 4, height: 23 };
        return sprite;
    });
}
