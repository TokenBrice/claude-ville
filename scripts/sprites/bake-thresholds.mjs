// The open hall in each source strip is a matte. Ajar and open reveal the
// same stationary interior through the moving leaves. Keep the graded sill,
// ironwork, stonework, closed frame and all alpha exactly as drawn.
import { join } from 'node:path';
import { ART_RAMPS as ramp } from '../../claudeville/src/config/artPalette.js';
import { hexToRgb } from './lib/color.mjs';
import { blankPng, clonePng, readPng, samePixels, setPx, writePng } from './lib/png.mjs';
import { spritesRoot } from './manifest-utils.mjs';

const oak = ramp.timber;
// Reuse the patina, leather and brass sampled from each facade.
const brass = [oak[3], ramp.trimGold[2]];
const flame = ramp.emissive;
const ink = ramp.ashlar[0];

// A single tiny taper. Its bright pixels share the sill's existing
// palette. The wick never competes with the village lamps for a light slot.
function candle(paint, x, y) {
    paint(x - 2, y, 5, 1, brass[0]);
    paint(x - 1, y - 1, 3, 1, brass[1]);
    paint(x - 1, y - 6, 2, 5, brass[1]);
    paint(x, y - 6, 1, 4, flame[1]);
    paint(x - 1, y - 9, 2, 2, flame[0]);
    paint(x, y - 10, 1, 3, flame[1]);
}

function archive(paint) {
    // Receding shelves. The lowest course catches the reading light.
    const bindings = [
        ['#50291b', ...ramp.clothCrimson],
        ramp.slate.slice(1),
        ['#583725', '#875b36', '#c38650'],
        ['#373944', '#5a6c8c', '#6f8eb0'],
        ['#3f271e', '#723f38', '#875132'],
    ];
    for (let row = 0; row < 4; row++) {
        const ledge = 31 + row * 10;
        const lit = row > 1 ? 1 : 0;
        for (let x = 6; x <= 30; x++) {
            const y = ledge - (x >> 1);
            const spine = Math.floor((x + row * 2) / 2);
            const book = bindings[(spine + row) % bindings.length];
            const height = 5 + ((spine * 7 + row) % 3);
            paint(x, y - 8, 1, 11, oak[0]);
            paint(x, y - height, 1, height, book[lit + ((x + row) % 2)]);
            if ((x + row) % 4 === 0) paint(x, y - height + 1, 1, 1, brass[lit]);
            paint(x, y, 1, 1, oak[2 + lit]);
            paint(x, y + 1, 1, 1, oak[1]);
            paint(x, y + 2, 1, 1, ink);
        }
    }
    for (const x of [10, 22, 29]) {
        paint(x, 22 - (x >> 1), 2, 43, oak[1]);
        paint(x, 24 - (x >> 1), 1, 38, oak[2]);
    }
    // Sloped lectern, ivory folio, a red ribbon over the near edge.
    for (let i = -9; i <= 9; i++) {
        const y = 57 + (i >> 1);
        paint(18 + i, y, 1, 12, oak[0]);
        paint(18 + i, y, 1, 3, oak[2]);
        paint(18 + i, y, 1, 1, brass[0]);
        if (Math.abs(i) > 6) continue;
        const page = y - 4 - Math.floor(Math.abs(i) / 4);
        paint(18 + i, page, 1, 6, ramp.clothCrimson[0]);
        paint(18 + i, page, 1, 4, brass[1]);
        paint(18 + i, page, 1, 3, i === 0 ? oak[3] : '#efdcb1');
        if (Math.abs(i) % 5 >= 2) paint(18 + i, page + 1, 1, 1, ramp.sand[2]);
    }
    paint(18, 57, 1, 6, ramp.clothCrimson[1]);
    paint(15, 61, 4, 9, oak[1]);
    paint(15, 61, 1, 7, oak[2]);
    candle(paint, 26, 55);
}

function command(paint) {
    // Shadow side of the stairwell, with the first flight returning behind
    // the far pier. Each nosing steps two across and one down.
    for (let x = 5; x < 36; x++) {
        const y = 37 - (x >> 1);
        paint(x, y, 1, 25, ramp.slate[0]);
        for (let step = 0; step < 5; step++) {
            const u = x - 15 + step * 4;
            if (u < 0 || u > 20) continue;
            const top = 28 + (u >> 1) + step * 4;
            paint(x, top, 1, 6, ramp.cinder[1]);
            paint(x, top, 1, 2, ramp.plaza[step >= 3 ? 1 : 0]);
            paint(x, top + 2, 1, 1, step >= 3 ? ramp.sand[2] : ramp.plaza[2]);
        }
    }
    // An unmarked hanging from the gallery, well behind the signal pennant.
    const cloth = ['#5b132a', '#732a31', '#a12f42', '#a4463f'];
    for (let x = 0; x < 12; x++) {
        const y = 11 + (x >> 1);
        const length = 19 - Math.min(x, 11 - x);
        paint(9 + x, y, 1, length, cloth[[0, 2, 3, 2, 1, 0, 0, 1, 2, 3, 2, 0][x]]);
        paint(9 + x, y + length - 2, 1, 1, oak[3]);
        paint(9 + x, y - 1, 1, 1, brass[0]);
    }
    paint(27, 27, 5, 17, oak[1]);
    paint(28, 27, 2, 16, oak[2]);
    paint(26, 26, 7, 2, brass[0]);
    candle(paint, 29, 25);
}

for (const [type, part, width, height, draw] of [
    ['archive', 'door', 35, 93, archive],
    ['command', 'gate', 40, 80, command],
]) {
    const src = readPng(new URL(`sources/${type}-${part}.png`, import.meta.url));
    if (src.width !== width * 3 || src.height !== height) throw Error(`Unexpected ${part} strip size`);
    const scene = blankPng(width, height);
    draw((left, top, w, h, color) => {
        const rgb = hexToRgb(color);
        for (let y = top; y < top + h; y++) {
            for (let x = left; x < left + w; x++) setPx(scene, x, y, rgb);
        }
    });
    const out = clonePng(src);
    for (const frame of [1, 2]) {
        let revealed = 0;
        for (let y = 0; y < height; y++) {
            for (let x = 0; x < width; x++) {
                const i = 4 * (y * src.width + frame * width + x);
                const j = 4 * (y * width + x);
                if (src.data.readUInt32BE(i) !== 0x1a1310ff || !scene.data[j + 3]) continue;
                scene.data.copy(out.data, i, j, j + 3);
                revealed++;
            }
        }
        if (!revealed) throw Error(`Empty ${part} reveal in frame ${frame}`);
    }
    const path = join(spritesRoot, 'buildings', `building.${type}`, `${part}.png`);
    if (process.argv.includes('--check')) {
        if (!samePixels(readPng(path), out)) throw Error(`Rebake ${path}`);
    } else writePng(path, out);
}
