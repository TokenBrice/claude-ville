// Integer art pixels shared by the Canvas depth pass and resident overlay.
import { ART_RAMPS } from '../../config/artPalette.js';
import { gradeTone } from './EffectStamps.js';

const { timber: oak, slate, trimGold: brass, clothCrimson: wax, sand, blossomIvory: ivory } = ART_RAMPS;
const ink = ART_RAMPS.ashlar[1];

// Folded vellum with a lit ridge, two tails and a carmine wax impression.
const LETTER = [
    '.###########.',
    '#IIIIIIIIIII#',
    '#PSIIIIIIISP#',
    '#IPSPIIIPSPI#',
    '#IIPSrrrSPII#',
    '#IPSrGwwrSPI#',
    '#PSPrrrwrPSP#',
    '#PPPPrwrPPPP#',
    '.###r###r###.',
    '...rr...rr...',
];
const LETTER_INKS = { '#': ink, I: ivory[3], S: oak[3], P: sand[3], r: wax[0], w: wax[1], G: brass[2] };

export function drawSealedLetter(ctx, x, y, tint, alpha) {
    // The director forwards its mark tint. The vellum and wax are physical
    // colours on the ungraded overlay, like the worktable's folio below.
    const lightGrade = tint?.worldTint ? tint.lightGrade : tint;
    const left = Math.round(x) - 6, top = Math.round(y) - 5;
    ctx.save();
    ctx.globalCompositeOperation = 'source-over';
    ctx.globalAlpha *= alpha;
    for (const [key, color] of Object.entries(LETTER_INKS)) {
        ctx.fillStyle = gradeTone(color, lightGrade);
        for (let row = 0; row < LETTER.length; row++) {
            const line = LETTER[row];
            for (let i = line.indexOf(key); i !== -1; i = line.indexOf(key, i)) {
                const start = i++;
                while (line[i] === key) i++;
                ctx.fillRect(left + start, top + row, i - start, 1);
            }
        }
    }
    ctx.restore();
}

// Two sizes of trestle. The longer board runs down the SE tile axis.
// Lay the planks in 2:1 perspective, then pick out a brass apron, two
// pegged trestles, the open folio, its ribbon and a quill in a jade pot.
function makeBoard(wide) {
    const length = wide ? 20 : 10, depth = 10, radius = length + depth;
    const pixels = new Map();
    function block(x, y, w, h, color) {
        for (let j = y; j < y + h; j++) {
            for (let i = x; i < x + w; i++) pixels.set((j + 40) * 64 + i + 32, color);
        }
    }
    const dot = (x, y, color) => block(x, y, 1, 1, color);
    for (let x = -radius; x <= radius; x++) {
        const back = Math.max(-2 * length - x, -2 * depth + x) >> 1;
        const front = Math.min(2 * depth + x, 2 * length - x) >> 1;
        block(x, back + 1, 1, front - back + 1, slate[1]);
    }
    for (const a of [3 - length, length - 3]) {
        for (const b of [-6, 6]) {
            const x = a - b, y = (a + b) >> 1;
            block(x - 2, y - 20, 5, 21, ink);
            block(x - 1, y - 18, 3, 18, oak[1]);
            block(x - 1, y - 18, 1, 17, oak[3]);
            block(x - 1, y - 3, 3, 1, brass[0]);
            dot(x - 1, y - 3, brass[1]);
        }
    }
    for (let x = -radius; x <= radius; x++) {
        const back = (Math.max(-2 * length - x, -2 * depth + x) >> 1) - 22;
        const front = (Math.min(2 * depth + x, 2 * length - x) >> 1) - 22;
        const lit = x < length - depth;
        block(x, back, 1, front - back + 6, ink);
        block(x, front + 1, 1, 3, lit ? oak[2] : oak[1]);
        dot(x, front, lit ? brass[1] : brass[0]);
        if ((x + radius) % 9 === 3) dot(x, front + 2, brass[1]);
        for (let y = back + 1; y < front; y++) {
            const seam = (2 * y - x) & 7;
            dot(x, y, seam < 2 ? oak[2] : oak[3]);
        }
    }
    for (let x = -10; x <= 8; x++) {
        const fold = Math.abs(x + 1);
        const y = -27 + (fold >> 2);
        block(x, y, 1, 10, oak[0]);
        block(x, y, 1, 8, !fold ? sand[0] : x < -1 ? ivory[3] : sand[4]);
        if (fold > 1 && fold < 8) {
            dot(x, y + 2, slate[2]);
            if (fold < 6) dot(x, y + 4, oak[2]);
        }
    }
    block(-2, -21, 2, 6, wax[1]);
    dot(-2, -15, wax[0]);
    block(9, -25, 6, 6, ink);
    block(10, -24, 4, 4, ART_RAMPS.surfGlow[0]);
    block(10, -25, 3, 1, brass[1]);
    for (let i = 0; i < 8; i++) {
        const x = 11 + (i >> 1);
        block(x, -25 - i, i > 2 ? 3 : 1, 1, slate[0]);
        if (i > 2) dot(x + 1, -25 - i, ivory[3]);
    }
    // Paint and grade by colour, folding adjacent texels into short runs.
    const runs = new Map();
    for (const index of [...pixels.keys()].sort((a, b) => a - b)) {
        const color = pixels.get(index);
        if (!runs.has(color)) runs.set(color, []);
        const row = runs.get(color);
        const x = (index & 63) - 32, y = (index >> 6) - 40;
        const previous = row.at(-1);
        if (previous && previous.y === y && previous.x + previous.width === x) previous.width++;
        else row.push({ x, y, width: 1 });
    }
    return runs;
}

const boards = [];
export function drawWorktable(ctx, item, lightGrade) {
    const board = boards[+item.wide] ||= { runs: makeBoard(item.wide) };
    const x = Math.round(item.x), y = Math.round(item.y);
    if (typeof document === 'undefined' || !ctx.drawImage) {
        paintBoard(ctx, board.runs, lightGrade, x, y);
        return;
    }
    // Two tiny bitmaps, repainted only when their graded palette changes.
    if (!board.canvas) {
        board.canvas = document.createElement('canvas');
        board.canvas.width = board.canvas.height = 64;
    }
    const key = lightGrade ? [...board.runs.keys()].map(color => gradeTone(color, lightGrade)).join('') : '';
    if (key !== board.key) {
        const target = board.canvas.getContext('2d');
        target.clearRect(0, 0, 64, 64);
        paintBoard(target, board.runs, lightGrade, 32, 40);
        board.key = key;
    }
    ctx.save();
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(board.canvas, x - 32, y - 40);
    ctx.restore();
}

function paintBoard(ctx, runs, lightGrade, x, y) {
    ctx.save();
    for (const [color, row] of runs) {
        ctx.fillStyle = gradeTone(color, lightGrade);
        for (const run of row) ctx.fillRect(x + run.x, y + run.y, run.width, 1);
    }
    ctx.restore();
}
