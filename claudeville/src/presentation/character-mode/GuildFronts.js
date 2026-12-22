// Furnishings on the two street faces of the guilds. All coordinates in the
// painters are integer art pixels relative to the foot of the piece. Positive
// u runs down the wall, d goes back under the eaves, z rises off the ground.
import { ART_RAMPS } from '../../config/artPalette.js';
import { tileToWorld } from './Projection.js';
import { lineOcclusionColumns, StaticPropSprite } from './StaticPropDrawables.js';

const { timber: oak, ashlar: stone, trimGold: gold, clothCrimson: red, slate,
    roofSlate: blue, sand, foliageDeep: leaf, blossom, shallowWater: jade,
    canopyOchre: honey, wetSlate: steel, snow } = ART_RAMPS;
const ink = stone[1];

function contact(p, x, y, half) {
    for (let i = -half; i <= half; i++) {
        const r = (half - Math.abs(i)) >> 1;
        p(x + i, y - 1 - r, stone[2], 1, 1 + r * 2);
    }
}

function post(p, x, y, height) {
    p(x - 3, y - height, ink, 7, height + 1);
    p(x - 2, y - height + 1, oak[2], 4, height - 2);
    p(x - 2, y - height + 1, honey[4], 1, height - 3);
    for (const top of [y - height + 4, y - 6]) {
        p(x - 4, top, ink, 9, 4);
        p(x - 3, top + 1, slate[2], 7, 2);
        p(x - 2, top + 1, stone[7], 2);
    }
}

// Project one course at a time, including the return at the high end. The
// front rail casts a thin dark line under the overhanging lip.
function plank(p, u0, u1, z, depth, height, top = honey[4], face = oak[2], end = oak[1]) {
    for (let d = depth; d >= 0; d--) {
        for (let u = u0; u <= u1; u++) {
            const x = u + d, y = ((u - d) >> 1) - z;
            if (!d || u === u1) {
                p(x, y, ink, 1, height + 1);
                if (u !== u0 && x !== u1 + depth) p(x, y + 1, d ? end : face, 1, height - 1);
            }
            const rim = d === depth || u === u0 || u === u1;
            const grain = top === honey[4] && d && (d % 5 === 0 || (u * 7 + d * 23) % 41 === 0);
            p(x, y, rim ? ink : grain ? oak[3] : top);
        }
    }
}

function shade(p, half, z, reach, cloth, stripe) {
    for (const u of [3 - half, half - 3]) {
        contact(p, u, u >> 1, 7);
        post(p, u, u >> 1, z + 3);
        for (let j = 0; j < 10; j++) {
            const x = u + (u < 0 ? j : -j);
            p(x, (x >> 1) - z + 10 - j, ink, 2, 4);
            p(x, (x >> 1) - z + 11 - j, oak[3], 2, 1);
        }
    }
    // Scalloped valance and alternating panels. The fabric falls faster
    // near the wall, then flattens into the stitched hem.
    for (let u = -half; u < half; u++) {
        const seam = (u + half) % 10;
        const colors = (u + half) % 20 < 10 ? cloth : stripe;
        const tip = 4 + Math.min(seam, 9 - seam, 3);
        const lip = (u >> 1) - z;
        p(u, lip, ink, 1, tip + 1);
        p(u, lip + 1, colors[0], 1, tip - 1);
        p(u, lip + tip - 1, gold[1]);
        for (let d = 0; d <= reach; d++) {
            const y = ((u - d) >> 1) - z - Math.round((d * d) / (reach * 2));
            const edge = u === -half || u === half - 1 || d === reach;
            const color = seam === 0 ? colors[0] : seam === 1 || d === 1 ? colors[2] : colors[1];
            p(u + d, y - 1, edge ? ink : color, 1, 2);
        }
    }
}

function bookWalk(p) {
    // Two recessed shelves, separated by a carved mullion. Gold title bands
    // and a few pale vellum spines catch light below the Archive windows.
    for (let u = -46; u <= 46; u++) p(u + 2, (u >> 1) - 33, ink, 1, 31);
    for (const z of [4, 16]) {
        for (let u = -45; u < 45; u += 4) {
            const n = ((u * 17 + z * 3) >> 2) & 31;
            const color = [red[0], oak[3], jade[0], sand[1], blue[4], red[1], oak[2]][n % 7];
            const top = (u >> 1) - z - 11 + (n % 3);
            p(u + 2, top, color, 3, 9);
            p(u + 2, top + 2, sand[3], 2);
            p(u + 2, top + 6, gold[0], 3);
        }
    }
    for (const z of [6, 18, 30]) plank(p, -46, 46, z, 2, 2);
    for (const u of [-46, 0, 46]) post(p, u, u >> 1, 31);
    plank(p, -49, 49, 33, 5, 3, stone[8], stone[6], stone[3]);
    for (const u of [-46, 0, 46]) p(u - 1, (u >> 1) - 25, gold[1], 3, 3);
}

function dispatch(p) {
    // A deep blue portico on the east wing. Leave the gated arch, petitioners
    // and dispatch chest on the south face in the clear.
    for (let u = -31; u <= 31; u++) {
        p(u + 2, (u >> 1) - 29, oak[0], 1, 24);
        if ((u + 31) % 12 === 0) p(u + 2, (u >> 1) - 29, oak[3], 2, 24);
    }
    for (const z of [7, 17, 27]) plank(p, -30, 30, z, 3, 2);
    for (const u of [-24, -12, 12, 24]) {
        p(u + 2, (u >> 1) - 14, gold[1], 4, 2);
        p(u + 4, (u >> 1) - 13, ink, 2);
    }
    for (const u of [-26, -2, 10]) {
        for (let i = 0; i < 7; i++) {
            p(u + i, ((u + i) >> 1) - 22, sand[i % 3 ? 2 : 0], 1, 3);
        }
    }
    shade(p, 40, 40, 16, [blue[2], blue[4], blue[6]], [blue[3], blue[5], blue[7]]);
}

function smithy(p) {
    // Shelter the existing tongs and billet rack. A riveted leather apron
    // hangs from the near upright.
    shade(p, 30, 36, 15, [red[0], red[1], honey[5]], [sand[0], sand[3], stone[8]]);
    for (let j = 0; j < 24; j++) {
        const w = j < 5 ? 3 : Math.min(7, 3 + (j >> 2));
        p(21 - w, j - 19, ink, w * 2 + 1);
        p(22 - w, j - 19, j === 13 ? oak[1] : honey[2], w * 2 - 1);
        p(22 - w, j - 19, honey[4]);
    }
    p(20, -18, gold[1], 3, 2);
    p(17, -5, oak[0], 8, 6);
    p(18, -4, honey[3], 6, 4);
    p(17, -5, gold[1], 2, 1);
    p(23, -5, gold[1], 2, 1);
}

function arbor(p, bucket) {
    // Lash the trellis to the upper eave. The lower beam crosses the heads
    // of standing patrons one tile inside the arcade, so it stays bare.
    for (let i = -64; i <= 64; i += 8) {
        for (let d = 0; d < 13; d++) {
            const y = ((i - d) >> 1) - 106;
            p(i + d, y, oak[0], 3, 5);
            p(i + d, y, honey[4], 2);
        }
    }
    plank(p, -66, 66, 106, 3, 4);
    for (let i = -63; i <= 63; i += 3) {
        const drop = Math.max(0, 14 - Math.abs(((i + 84) % 42) - 21) * 2);
        const y = (i >> 1) - 106;
        for (let j = -6; j <= drop + 2; j += 3) {
            const n = ((i + 71) * 193 + (j + 7) * 113) % 31;
            const x = i + (n & 3);
            p(x - 2, y + j, leaf[1], 6, 4);
            p(x - 1, y + j - 1, leaf[j <= 0 ? 5 : 3], 4, 4);
            p(x - 2, y + j, leaf[j <= 0 ? 7 : 5], 3, 2);
            // Snow caps the head of each strand, a leaf course per bucket.
            if (j < 3 * bucket - 6) {
                p(x - 1, y + j - 1, snow[2], 4, 3);
                p(x - 2, y + j - 1, snow[j <= -6 ? 4 : 3], 3, 2);
            } else if (n < 5 && !bucket) {
                p(x, y + j + 2, blossom[0], 3, 3);
                p(x, y + j + 1, blossom[3], 2, 2);
            }
        }
    }
}

function bench(p) {
    for (const u of [-19, 19]) {
        contact(p, u, u >> 1, 7);
        post(p, u + 7, (u >> 1) - 4, 22);
        post(p, u, u >> 1, 9);
    }
    plank(p, -24, 24, 10, 9, 4);
    plank(p, -17, 31, 27, 2, 7);
    for (let u = -19; u <= 19; u++) p(u + 5, (u >> 1) - 13, oak[2]);
    // A striped wool throw folded over one end.
    for (let u = -16; u <= -6; u++) {
        const y = (u >> 1) - 10;
        const stripe = u === -14 || u === -9;
        p(u, y, stripe ? sand[1] : red[0], 1, 6);
        if (u % 2) p(u, y + 6, sand[2]);
        for (let d = 0; d < 8; d++) p(u + d, ((u - d) >> 1) - 10, stripe ? sand[4] : red[1]);
    }
}

function oreBin(p, amber) {
    const ore = amber ? [honey[2], honey[4], honey[6], sand[4]] : [slate[1], jade[0], jade[1], jade[2]];
    for (let u = -19; u <= 9; u += 4) contact(p, u, u >> 1, 6);
    plank(p, -20, 10, 16, 17, 16, oak[0]);
    // Angular chunks in an open hopper, a few facets above the rim.
    for (let d = 14; d > 0; d -= 4) {
        for (let u = -17; u <= 7; u += 6) {
            const n = (d * 13 + (u + 17) * 7 + (amber ? 5 : 0)) % 11;
            const h = (amber ? 3 : 5) + (n % 5) + (Math.abs(u + 6) < 9 ? 4 : 0);
            const bottom = ((u - d) >> 1) - 15;
            for (let j = 0; j < h; j++) {
                const w = Math.min(4, j + 1);
                const x = u + d - w + ((j * (n % 3 - 1)) >> 2);
                p(x, bottom - h + j, ore[0], 2 * w + 1);
                p(x + 1, bottom - h + j, ore[1], 2 * w - 1);
                p(x + 1, bottom - h + j, ore[j < 3 ? 3 : 2], w);
            }
        }
    }
    for (let u = -20; u <= 10; u++) {
        const y = u >> 1;
        p(u, y - 15, oak[2], 1, 14);
        for (const z of [5, 10, 15]) p(u, y - z, oak[1]);
        if ((u + 20) % 15 < 3) {
            p(u, y - 15, slate[1], 2, 15);
            p(u, y - 4, steel[1]);
        }
    }
    for (let d = 0; d < 18; d++) {
        const y = ((10 - d) >> 1);
        for (const z of [5, 10]) p(11 + d, y - z, oak[0]);
        if (d % 14 < 3) {
            p(11 + d, y - 16, slate[1], 1, 15);
            p(11 + d, y - 4, steel[1]);
        }
    }
    plank(p, -21, 11, 17, 2, 3);
    for (let d = 0; d < 18; d++) p(11 + d, ((10 - d) >> 1) - 17, honey[3], 1, 2);
}

function chalkRail(p) {
    // The standing slate and all the writing are live building layers.
    // Keep this low rail stocked with plain chalk and an eraser.
    for (const u of [-34, 34]) {
        contact(p, u, u >> 1, 7);
        post(p, u, u >> 1, 20);
    }
    plank(p, -40, 40, 20, 11, 5);
    for (let j = 0; j < 3; j++) p(-20 + j * 3, -35 + j, stone[8], 2, 4);
    p(23, -21, oak[0], 11, 6);
    p(24, -21, slate[3], 9, 3);
    p(25, -22, sand[3], 7, 2);
}

function stool(p) {
    contact(p, 0, -1, 11);
    for (const x of [-6, 6, 0]) {
        p(x - 2, -13, ink, 5, x ? 10 : 14);
        p(x - 1, -12, oak[3], 2, x ? 8 : 12);
    }
    plank(p, -10, 0, 12, 10, 4, honey[5]);
}

function pierRail(p) {
    // Sail loft drying rack on the quay between the jib and counting house.
    // The block and tackle on the jib and the berths beyond are left open.
    for (const u of [-15, 15]) {
        contact(p, u, u >> 1, 6);
        post(p, u, u >> 1, 40);
    }
    plank(p, -19, 19, 39, 3, 4);
    for (let u = -10; u <= 10; u++) {
        const y = (u >> 1) - 37;
        const h = 22 + (u < -7 ? 3 : u < 5 ? 1 : 0);
        const fold = (u + 10) % 7;
        p(u, y, ink, 1, h);
        p(u, y + 1, sand[fold === 0 ? 0 : fold < 3 ? 2 : 4], 1, h - 2);
        p(u, y + h - 6, fold < 2 ? red[0] : red[1], 1, 3);
        if (fold === 1) p(u, y - 2, honey[2], 2, 6);
    }
    // A line coiled against the near post.
    for (let i = 0; i < 4; i++) {
        for (let x = -6; x <= 6; x++) {
            const y = (Math.abs(x) >> 1) - i * 2;
            p(13 + x, y, ink, 1, 3);
            p(13 + x, y, x < 0 ? sand[1] : honey[3]);
        }
    }
}

function longGlass(p) {
    // Three legs under the keeper's fixed lookout glass.
    contact(p, 0, -4, 15);
    for (const dx of [-13, 12, 2]) {
        for (let j = 0; j <= 25; j++) {
            const x = Math.round(dx * j / 25), y = j - (dx === 2 ? 26 : 31);
            p(x - 2, y, ink, 5, 2);
            p(x - 1, y, j > 21 ? slate[2] : oak[3], 3);
            p(x - 1, y, j > 21 ? steel[2] : honey[5]);
        }
    }
    p(-5, -34, ink, 11, 8);
    p(-4, -33, gold[0], 9, 5);
    p(-1, -31, gold[2], 3, 2);
    for (let x = -21; x <= 16; x++) {
        const r = x < -16 ? 7 : x < 1 ? 5 : x < 11 ? 4 : 3;
        const y = (x >> 2) - 34;
        const band = x === -16 || x === -3 || x === 0 || x === 10 || x === 15;
        p(x, y - r, ink, 1, r * 2 + 1);
        p(x, y - r + 1, band ? oak[1] : gold[0], 1, r * 2 - 2);
        p(x, y - r + 2, band ? honey[4] : gold[1], 1, r - 1);
        p(x, y - r + 2, sand[4]);
    }
    p(-22, -44, ink, 4, 10);
    p(-21, -43, jade[0], 2, 7);
    p(-21, -43, jade[2], 2, 2);
}

function ward(p) {
    // Low precinct walls with stepped coping and an inlaid compass rose.
    plank(p, -20, 20, 11, 8, 11, stone[7], stone[4], stone[2]);
    plank(p, -21, 21, 13, 10, 3, stone[8], stone[6], stone[3]);
    for (let x = -18; x <= 18; x++) {
        const y = (x >> 1) - 6;
        p(x, y - 2, slate[1], 1, 5);
        p(x, y + Math.abs((x + 18) % 8 - 4) - 2, steel[2]);
    }
    for (const u of [-22, 14]) {
        const top = u < 0 ? 29 : 22;
        plank(p, u - 4, u + 9, 4, 13, 5, stone[7], stone[5], stone[2]);
        plank(p, u - 3, u + 8, top, 11, top - 3, stone[7], stone[6], stone[3]);
        for (let x = -3; x <= 19; x++) {
            const y = ((u + 8 - Math.abs(x - 8)) >> 1) - top;
            p(u + x, y + 3, stone[2], 1, 2);
            p(u + x, y + 5, gold[0]);
            p(u + x, y + top - 5, stone[4]);
        }
        plank(p, u - 4, u + 9, top + 3, 13, 3, stone[8], stone[6], stone[2]);
        const cy = (u >> 1) - top + 12;
        for (let x = -4; x <= 4; x++) {
            const r = 4 - Math.abs(x);
            p(u + 2 + x, cy - r, slate[1], 1, r * 2 + 1);
            p(u + 2 + x, cy, gold[1]);
        }
        p(u + 2, cy - 4, gold[1], 1, 9);
        p(u + 1, cy - 1, sand[4], 3, 3);
    }
}

// Offsets from each landmark's footprint origin, in tiles. The wall axis
// determines both the projection of the joinery and the individual slice
// depths. StaticPropSprite caches each whole painting once for all slices.
const fronts = [
    // landmark, part, dx, dy, wall direction, local bounds, painter, material
    ['archive', 'stacks', 2.25, 3.25, 1, [-50, -64, 60, 26], bookWalk],
    ['command', 'portico', 5.25, 2.25, -1, [-58, -79, 45, 23], dispatch],
    ['tavern', 'arbor', 2, 2.75, 1, [-68, -147, 80, -50], arbor, 'foliage'],
    ['tavern', 'bench', 4.25, 2, -1, [-36, -41, 27, 15], bench],
    ['forge', 'awning', 4.25, 1.25, -1, [-48, -70, 36, 18], smithy],
    ['mine', 'copper', 4.125, 0, -1, [-31, -45, 27, 8], p => oreBin(p, true)],
    ['mine', 'crystal', 4.125, 1.375, -1, [-31, -45, 27, 8], p => oreBin(p, false)],
    ['taskboard', 'rail', 2, 2.875, 1, [-42, -50, 53, 21], chalkRail],
    ['taskboard', 'westSeat', 1, 3.375, 1, [-12, -25, 13, 5], stool],
    ['taskboard', 'eastSeat', 3, 3.375, 1, [-12, -25, 13, 5], stool],
    ['portal', 'westWing', 0.375, 4.125, 1, [-27, -52, 38, 16], ward, 'stone'],
    ['portal', 'eastWing', 4.125, 2.25, -1, [-38, -52, 27, 16], ward, 'stone'],
    ['watchtower', 'glass', 0.1875, 4.6875, 1, [-24, -49, 18, 4], longGlass, 'metal'],
    ['harbor', 'canvas', 2.25, 3.125, -1, [-23, -53, 23, 11], pierRail],
];

export function buildGuildFrontSprites(buildings, snowBucket = () => 0) {
    const sprites = [];
    for (const [type, name, dx, dy, direction, box, paint, materialClass = 'timber'] of fronts) {
        const position = buildings?.get?.(type)?.position;
        if (!position) continue;
        const tileX = position.tileX + dx, tileY = position.tileY + dy;
        const [left, top, right, bottom] = box;
        // Keep sort depth on the ground plane. IsometricRenderer applies the
        // surface registry's height to sprite.y along with all district props.
        const sprite = new StaticPropSprite({
            id: 'guild.' + type + '.' + name, tileX, tileY, materialClass,
            bounds: { left, top, right, bottom },
            occlusionColumns: lineOcclusionColumns({
                left, right, width: 16, originY: tileToWorld(tileX, tileY).y, slope: direction / 2,
            }),
            drawFn(ctx, x, y) {
                const ox = Math.round(x), oy = Math.round(y);
                paint((u, v, color, width = 1, height = 1) => {
                    ctx.fillStyle = color;
                    ctx.fillRect(ox + (direction > 0 ? u : 1 - u - width), oy + v, width, height);
                }, snowBucket());
            },
        });
        // Use the host wall's exact per-pixel depth for attached joinery.
        // A single ground line would sink the near end into a sloping wall.
        if (name === 'portico' || name === 'stacks' || name === 'arbor' || name === 'awning') {
            sprite.wallSurfaceId = 'building.' + type;
        }
        // These two furnishings share the wall that lifts for inspection.
        if (type === 'command' || type === 'archive') sprite.cutawayOwner = type;
        sprites.push(sprite);
    }
    return sprites;
}
