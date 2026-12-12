// Three Waters • permanent furniture. All coordinates are art pixels. A cut
// has two small, independently cached plates: the wall behind the instruments
// and the lip in front of the furniture. Open rooms use a normal building part
// at the depth of the wall, behind the visit tiles and the separate arcade.
import { ART_RAMPS } from '../../config/artPalette.js';
import { apertureRasterBounds } from './BuildingApertureModel.js';
import { getOpenFrontProfile, parseArchRows } from './OpenFront.js';

const { ashlar: stone, slate, timber: oak, sand, trimGold: gold, clothCrimson: red,
    deepWater: blue, shallowWater: jade, canopyOchre: honey, emissive: flame } = ART_RAMPS;
const ink = stone[1];
const colors = {
    '#': ink, a: slate[0], b: slate[1], c: slate[2], d: slate[3],
    s: stone[3], k: stone[5], l: stone[8], p: sand[4], w: sand[1],
    t: oak[0], u: oak[1], v: oak[2], x: oak[3], y: honey[5],
    g: gold[0], G: gold[1], o: gold[2], O: flame[1], '*': flame[2],
    r: red[0], R: red[1], j: jade[0], J: jade[2], n: blue[1],
};

// A stamp on a wall follows its stepped course. Loose objects (a lamp,
// a wheel, a book) stay upright in the picture plane.
function stamp(dot, x, y, rows) {
    for (let j = 0; j < rows.length; j++) {
        for (let i = 0; i < rows[j].length; i++) {
            const color = colors[rows[j][i]];
            if (color) dot(x + i, y + j, color);
        }
    }
}

function block(dot, x, y, w, h, color) {
    for (let i = 0; i < w; i++) for (let j = 0; j < h; j++) dot(x + i, y + j, color);
}

function lamp(dot, x, y) {
    stamp(dot, x - 3, y - 5, [
        '...#...', '..#g#..', '.#Gog#.', '#gxvxg#', '.#O*O#.',
        '.#O*O#.', '.#GOG#.', '.#gxg#.', '..###..', '...g...',
    ]);
}

// Rounded stone light well. Keep the reveal thick on the unlit side,
// the glass recessed and the lower bevel bright in reflected light.
function lancet(dot, x, y, w, h, warm) {
    const glass = warm ? [honey[3], honey[5], flame[1]] : [blue[1], jade[0], jade[2]];
    for (let i = 0; i < w; i++) {
        const edge = Math.min(i, w - 1 - i);
        const rise = Math.max(0, (w >> 1) - edge - 1);
        for (let j = rise; j < h; j++) {
            const rim = Math.min(edge, j - rise, h - j - 1);
            let c = rim === 0 ? stone[2] : rim === 1 ? stone[i < w / 2 ? 4 : 7] : slate[0];
            if (rim > 2 && i !== w >> 1 && j !== h - 8) {
                c = glass[j < rise + 6 ? 0 : (i + j) % 8 < 2 ? 2 : 1];
            }
            dot(x + i, y + j, c);
        }
        dot(x + i, y + h, stone[7]);
        dot(x + i, y + h + 1, stone[3]);
    }
}

// A carpet runs parallel to the cut, with a selvedge and woven diamonds.
function runner(dot, x, y, w, h) {
    for (let i = 0; i < w; i++) for (let j = 0; j < h; j++) {
        const edge = Math.min(i, j, w - 1 - i, h - 1 - j);
        const diamond = Math.abs(i % 10 - 5) + Math.abs(j - (h >> 1));
        dot(x + i, y + j, edge === 0 ? ink : edge === 1 ? honey[4]
            : diamond === 3 ? red[1] : diamond === 0 ? honey[5] : red[0]);
    }
}

function hall({ wall, upright }) {
    // Recessed dispatch bays, a pair of gilded standards and the chart niche.
    for (const left of [2, 28, 54]) {
        for (let i = 0; i < 25; i++) {
            const edge = Math.min(i, 24 - i);
            const crown = [9, 6, 5, 4, 3, 3, 2, 2, 1][edge] ?? 1;
            for (let j = 0; j < 19; j++) {
                const r = j - crown;
                const pool = (i - 12) ** 2 + (j - 10) ** 2;
                const c = r < 0 ? stone[2] : !r ? stone[5] : r === 1 || edge === 0 ? ink
                    : r < 4 || j > 16 ? slate[0] : pool < 30 ? honey[3] : pool < 60 ? stone[2] : slate[1];
                wall(left + i, j, c);
            }
        }
        block(wall, left, 18, 25, 1, oak[3]);
        block(wall, left, 19, 25, 2, oak[0]);
        block(wall, left + 1, 10, 1, 10, stone[6]);
        if (left === 28) {
            stamp(wall, 34, 5, [
                'tgggggggggggt', 'gppwpwwppppwg', 'gpwwjwpwwwpwg', 'gwjjjjwwppwwg',
                'gwwwwjjwpwwwg', 'gpwwwjwwwpppg', 'gwpwjjjppwwpg', 'tgggggggggggt',
            ]);
        } else {
            stamp(wall, left + 9, 5, [
                'gGGGGGg', 'trRRRrt', 'trRoRrt', 'troport', 'trRoRrt', 'trRRRrt',
                'trRRRrt', 'trogort', 'trr.rrt', '.r...r.',
            ]);
        }
    }
    for (const x of [27, 53]) upright(lamp, x, 11);
    runner(wall, 8, 24, 66, 11);
}

function library({ wall, upright }) {
    // Keep the Loom's full 48 × 36 hanging and the shelf underneath free.
    // Daylight falls diagonally across the limestone from the end lancets.
    lancet(wall, 3, 13, 15, 35, true);
    lancet(wall, 94, 12, 15, 36, true);
    for (const x of [21, 76, 91]) {
        block(wall, x, 13, 3, 34, stone[2]);
        block(wall, x + 1, 16, 1, 31, stone[7]);
        for (const v of [15, 43]) {
            block(wall, x - 1, v, 5, 2, stone[4]);
            block(wall, x - 1, v, 5, 1, stone[8]);
        }
    }
    // A narrow upper gallery of vellum volumes; the counted spines live
    // below on the opposite side, on the compaction cabinet.
    for (const row of [21, 30, 39, 48]) {
        block(wall, 79, row - 8, 12, 9, oak[0]);
        for (let i = 0; i < 5; i++) {
            const book = (i * 7 + row) % 5;
            block(wall, 80 + i * 2, row - 6 + (book % 3), 1, 6 - book % 3,
                [stone[6], red[1], honey[4], jade[0], honey[6]][book]);
            wall(80 + i * 2, row - 2, gold[1]);
        }
        block(wall, 79, row, 12, 1, oak[3]);
    }
    for (const x of [21, 76]) upright(lamp, x, 23);
    for (let i = 0; i < 12; i++) {
        block(wall, 96 - i, 64 + i, 10, 1, sand[2 + (i % 2)]);
    }
    // Oak surround below the hanging, with four supporting brackets.
    block(wall, 4, 43, 38, 9, slate[0]);
    block(wall, 4, 42, 38, 1, oak[3]);
    for (const x of [4, 16, 28, 40]) block(wall, x, 43, 1, 8, oak[1]);
    for (const x of [4, 16, 28, 40]) stamp(wall, x, 51, ['xx', 'vt', 'ut', 't.']);
    runner(wall, 3, 78, 105, 13);
}

function loft({ wall, upright }, tower) {
    // The upper course is a dark recess for real signal lamps and overflow.
    const w = tower ? 39 : 32, floor = tower ? 26 : 21;
    for (let i = 2; i < w; i++) {
        for (let j = 2; j < floor; j++) {
            const light = Math.abs(i - 6) + Math.abs(j - floor + 4);
            const c = j < 5 || j === floor - 1 ? slate[0] : j < 12 ? slate[1]
                : light < 7 ? honey[4] : light < 12 ? honey[2] : i % 6 ? stone[2] : oak[0];
            wall(i, j, c);
        }
        wall(i, floor, oak[3]);
        wall(i, floor + 1, oak[0]);
    }
    if (tower) {
        lancet(wall, 26, 6, 13, 17, false);
        upright(lamp, 6, 20);
        // Folded signal pennants and a salt-stained chart chest.
        stamp(wall, 17, 17, [
            '..ppww#..', '.rrrrrr#.', 'gGGgggggt', 'xvvvgvvvt', 'vuuuguuut', 'tuuvvuuut', 'ttttttttt',
        ]);
    } else {
        // Oriel over the chart table, half-rolled navigational chart.
        stamp(wall, 21, 11, [
            '#ggggggggg#', 'gpwwpppwwwg', 'gwwjjwppwpg', 'gpwwjjjwjwg',
            'gpwwwjjjjwg', 'gwwppwwwpwg', '#GgggggggG#',
        ]);
        stamp(wall, 4, 13, ['..p..', '.pG#.', '#Gog#', '.#g#.', '..#..']);
    }
}

function drift({ wall, upright }) {
    // Undercut the vein. The six sockets and numeral are all live paint.
    for (let i = 10; i < 54; i++) {
        const split = (i >> 2) % 3;
        block(wall, i, 4 + split, 1, 9, slate[0]);
        wall(i, 13 + split, slate[2]);
    }
    upright(lamp, 6, 15);
    // Chain hoist over the timbered recess, heavy hanging hook.
    for (let j = 3; j <= 21; j++) wall(29, j, j % 3 ? stone[4] : ink);
    stamp(wall, 26, 17, ['.####.', '#kcsk#', '#c#sc#', '.#sk#.', '..sk..', '#.sk..', '#kks..', '.##...']);
    for (let i = 0; i < 20; i++) {
        wall(16 + i, 36 + (i >> 3), slate[0]);
        wall(16 + i, 37 + (i >> 3), stone[5]);
    }
}

// Raised near wall. Return posts, capstones and the lower brass rail stay
// below the work surface. The Archive's five cut buttresses get carved faces.
function sill({ wall, width }, type) {
    const archive = type === 'archive';
    const h = { command: 34, archive: 91, harbor: 29, watchtower: 36, mine: 40 }[type];
    const timber = type === 'harbor' || type === 'watchtower';
    for (let i = 2; i < width - 2; i++) {
        const joint = (i + 2) % (timber ? 16 : 11) === 0;
        wall(i, h, joint ? ink : timber ? honey[5] : stone[8]);
        wall(i, h + 1, joint ? stone[2] : timber ? oak[2] : stone[5]);
        if (joint && timber) wall(i, h, gold[1]);
    }
    if (archive) {
        for (const i of [9, 31, 53, 75, 98]) {
            stamp(wall, i, 85, ['llllll', 'kssssw', 'ksbbsk', 'ksggsk', 'ksbbsk', 'kssssk', 'llllll']);
        }
    } else {
        // Give the chart table and keeper's desk the full width of their tops.
        const ends = type === 'harbor' ? [3] : type === 'watchtower' ? [width - 6] : [3, width - 6];
        for (const i of ends) {
            stamp(wall, i, h - 6, timber
                ? ['ggg', 'xyu', 'xvu', 'xvu', 'ggg', 'vut']
                : ['lll', 'wks', 'sks', 'sks', 'sks', 'llk']);
        }
    }
}

const rooms = { command: hall, archive: library, harbor: p => loft(p, false), watchtower: p => loft(p, true), mine: drift };

function smithy(dot) {
    // Peg rail and hanging tongs on the cool wall behind the stump.
    const rail = (x, y, c) => dot(38 + x, 132 + y - (x >> 1), c);
    block(rail, 0, 0, 22, 4, oak[0]);
    block(rail, 0, 1, 22, 1, oak[3]);
    for (const x of [2, 10, 17]) {
        stamp(rail, x, 1, ['.G.', '#k#', 'k#s', 's#d', '.s.', 'd#c', 'c#b', 's#a', 'a.a']);
    }
    // Contact shadow and a steel-edged stump against the earthen floor.
    for (let i = 0; i < 16; i++) block(dot, 43 + i, 165 - Math.abs(i - 8) % 2, 1, 3, stone[2]);
    stamp(dot, 40, 153, [
        '....###########....', '####ldddllllll###..', '.#dkdccddddccdkkk#.',
        '..#ccbbcccbbbbba#..', '...###abbbba####...', '......#abcba#......',
        '.....#accccca#.....', '....#kksssssaa#....', '...#vxyvvvxvvut#...',
        '...#xxuvxuvvuut#...', '...#dccccbbbbaa#...', '...#vxuvxuvvuut#...',
        '...#xvuvvuxuuut#...', '....#vuvvuvuut#....', '.....#########.....',
    ]);
    // Firebox hood. Its opening, cycle and banked embers remain original.
    const hood = (x, y, c) => dot(x + 70, y + 134 - (x >> 1), c);
    block(hood, 0, 0, 14, 4, slate[0]);
    block(hood, 0, 1, 14, 1, stone[4]);
    for (const x of [1, 6, 11]) hood(x, 2, gold[1]);
    stamp(dot, 84, 152, ['#vvv#', '#xuv#', '#gug#', '#xuv#', '#vut#', '#####']);
}

function taproom(dot) {
    const counter = (x, y, c) => dot(114 + x, 178 - (x >> 1) + y, c);
    // Dyed counter cloth between the existing tankards.
    runner(counter, 9, 0, 20, 8);
    stamp(dot, 128, 165, [
        '...pp....', '..#gj#...', '..#jn#...', '.#jJjn#..', '.#Jjnn#..',
        '.#jnnn#..', '.#nwwn#..', '.#jwwn#..', '.#nnnn#..', '..####...',
    ]);
    stamp(dot, 136, 169, ['..wwp..', '.wypyy.', 'ppyyyxw', 'skwwwws', '.#####.']);
    // Wool runner inside the colonnade. A changing endpoint follows the
    // perpendicular return of the floor at the easternmost post.
    const rug = (x, y, c) => {
        const u = 56 + x - y, v = 201 + Math.floor((x + y) / 2);
        if (u >= 42 && u < 154) dot(u, v, c);
    };
    runner(rug, 0, 0, 97, 12);
    // A cooper's brass taps and two hand-thrown green wine jugs.
    for (const [x, y] of [[97, 168], [109, 162], [102, 151], [114, 145]]) {
        stamp(dot, x, y, ['.gGg.', '#oGx#', '.#G#.', '..g#.']);
    }
    for (const [x, y] of [[124, 119], [134, 114]]) {
        stamp(dot, x, y, ['.wg..', '.jn..', 'jJn#.', 'jjn#.', 'nnn#.']);
    }
}

function scriptorium(dot) {
    // A pigeonhole desk suspended from both posts under the chalk slate.
    // No paper on the board itself and no counterfeit plan marks.
    const face = (x, y, c) => dot(76 + x, 122 + (x >> 1) + y, c);
    for (let i = 0; i < 90; i++) {
        const post = i % 15;
        const edge = Math.min(i, 89 - i);
        for (let j = 0; j < 19; j++) {
            let c = j < 4 ? slate[0] : j < 6 ? oak[3] : oak[0];
            if (j > 6 && j < 15) c = post === 0 ? oak[3] : post === 1 ? oak[2] : slate[0];
            if (j === 15) c = honey[4];
            if (j === 16) c = oak[2];
            if (edge < 3) c = edge === 0 ? ink : edge === 1 ? oak[3] : oak[1];
            face(i, j, c);
        }
        const brace = Math.min(edge, Math.abs(i - 45));
        if (brace < 9) block(face, i, 19, 1, 9 - brace, brace < 3 ? oak[1] : oak[2]);
    }
    for (const i of [3, 33, 48, 78]) {
        stamp(face, i, 9, ['.########..', '.wwwwwwwg..', '.....###...', 'wppppppppg.', 'kkkkkkkkks.', '.wwwwwwwwg.']);
    }
    // Projecting writing ledge with a brass ruler, chalk and a quill pot.
    for (let x = 0; x < 85; x++) {
        for (let y = 0; y <= 7; y++) {
            dot(79 + x - y, 125 + ((x + y) >> 1), y === 7 ? sand[0] : y % 3 ? honey[4] : oak[3]);
        }
    }
    block(face, -4, 10, 85, 2, oak[1]);
    block(face, -4, 10, 85, 1, oak[3]);
    stamp(face, 22, 6, ['lll..wppp..', '.lll.wwwww.']);
    stamp(face, 48, 6, ['gyyygyyygyyygyyyg', 'ggggggggggggggggg']);
    stamp(dot, 87, 125, [
        '...........p', '.........ppw', '........plw.', '.......ppw..', '......pww...',
        '.....pw.w...', '.....w......', '..###w#.....', '.#lgggw#....', '.#djnnn#....',
        '.#jnnna#....', '..#####.....',
    ]);
}

function observatory(dot) {
    // Two recessed astronomical instruments flanking the threshold. The
    // slumber mask, vortex and the dais where the ritual lands stay clear.
    for (const [x, y] of [[87, 91], [211, 135]]) {
        const wall = (i, j, c) => dot(x + i, y + j + (i >> 1), c);
        lancet(wall, 0, 0, 13, 32, false);
        stamp(wall, 4, 9, ['..g..', '..G..', '..o..', '..G..', '..g..', '.gog.', 'gGGoG', '.gGg.', '..g..']);
    }
    // Brass armillary sphere on a tripod at the west edge of the dais.
    stamp(dot, 59, 141, [
        '..........g..........', '.........gGg.........', '......gGGoGGgg.......',
        '....gG..y...ggg......', '...Gg..y...g..xg.....', '..Gy..G...g....xg....',
        '..g.yyG..g......g....', '.g...yoGg.......xg...', '.G...Gggyy.......g...',
        '.g...Gg..yGy.....g...', '.g...og...o.yy...g...', '..g.gG.....y..y.g....',
        '..gG.x.....y...Gg....', '...G.x....y...gG.....', '....gGg..y..gGg......',
        '......ggGGGgg........', '........#G#..........', '.......#yGx#.........',
        '......#Gxvvg#........', '.....#gx#v#vg#.......', '....#gx.#v#.vg#......',
        '...#gv..#v#..vg#.....', '..#gx..#vv#...vg#....', '..##....##.....##....',
    ]);
    // A bound atlas on an angled stone lectern opposite the brass sphere.
    stamp(dot, 215, 204, ['...sssssss...', '.ssssssssssk.', 'sssssssssskkk', '..sssssskkk..']);
    stamp(dot, 211, 191, [
        '........##..........', '......##pp##........', '....##ppkwpp##......',
        '..##ppkwppkppp##....', '##ppkwpkppppkwpp##..', '#ppwppppkjjpppkppp#.',
        '#rwpppkwppkjjpppwr#.', '.#rrwpppkwppkpwrr#..', '...#rrwpppppwrr#....',
        '.....#rrwppwr#......', '......#ksrrs#.......', '.......#kss#........',
        '.......#kss#........', '......#wkksk#.......', '.....#llkksss#......',
        '......#kksss#.......', '........###.........',
    ]);
}

const galleries = {
    forge: { left: 38, top: 119, width: 54, height: 50, paint: smithy },
    tavern: { left: 41, top: 112, width: 121, height: 148, paint: taproom },
    taskboard: { left: 71, top: 120, width: 96, height: 73, paint: scriptorium },
    portal: { left: 51, top: 90, width: 182, height: 120, paint: observatory },
};

export function hasOpenRoom(type) {
    return Object.hasOwn(galleries, type);
}

// Small native-pixel plates are built once, without reading back any assets.
// On the open floors omit the precise arch runs, even when nobody is inside
// to trigger a second draw of the lintel. No new visit or occlusion geometry.
export function guildInteriorPixels(type, cut = null, front = false) {
    const { left, top, width, height } = cut ? apertureRasterBounds(cut) : galleries[type];
    const pixels = new Uint8ClampedArray(width * height * 4);
    const dot = (x, y, color) => {
        if (x < left || y < top || x >= left + width || y >= top + height) return;
        const offset = ((y - top) * width + x - left) * 4;
        const rgb = parseInt(color.slice(1), 16);
        pixels[offset] = rgb >> 16;
        pixels[offset + 1] = rgb >> 8 & 255;
        pixels[offset + 2] = rgb & 255;
        pixels[offset + 3] = 255;
    };
    if (cut) {
        const row = x => cut.top + Math.round(cut.slope * x);
        const wall = (x, y, c) => dot(left + x, row(x) + y, c);
        const upright = (draw, x, y) => draw(dot, left + x, row(x) + y);
        if (front) sill({ wall, width }, type);
        else rooms[type]({ wall, upright });
    } else {
        galleries[type].paint(dot);
        const profile = getOpenFrontProfile(type);
        if (profile) {
            for (const [y, x, len] of parseArchRows(profile.frontArchRows)) {
                if (y < top || y >= top + height) continue;
                const start = (y - top) * width;
                const a = Math.max(x, left), b = Math.min(x + len, left + width);
                if (a < b) pixels.fill(0, (start + a - left) * 4, (start + b - left) * 4);
            }
        }
    }
    return { left, top, width, height, pixels };
}
