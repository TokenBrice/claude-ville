// Static terrain at one art pixel per texel. Paint each promontory separately
// so a restage only needs one small patch of the island in memory at a time.
import { ramp, snowCovers, stamp } from './WorldPixelStamp.js';
import { HIGHLAND_ROUTES, VILLAGE_TERRAIN_REVISION, planeHeight, projectSurface, tileCoords } from './SurfaceProjection.js';

export const isHighland = route => HIGHLAND_ROUTES.includes(route);

const stone = ramp('ashlar'), cliff = ramp('cliff'), slate = ramp('slate'), gold = ramp('trimGold');
const paving = ramp('plaza'), cool = ramp('plazaCool'), green = ramp('foliageDeep'), leaf = ramp('foliageSun');
const snow = ramp('snow'), dormant = ramp('grassDormant');
const flower = ramp('blossom'), ivory = ramp('blossomIvory'), oak = ramp('timber'), jade = ramp('shallowWater');

function grain(x, y) {
    let n = Math.imul(x, 7193) ^ Math.imul(y, 31337);
    n = Math.imul(n ^ (n >>> 13), 0x45d9f3b);
    return (n ^ (n >>> 16)) & 255;
}

function patch(tiles) {
    const left = Math.min(...tiles.map(t => t.x)) - 48;
    const top = Math.min(...tiles.map(t => t.y - t.height)) - 80;
    const width = Math.max(...tiles.map(t => t.x)) + 48 - left;
    const height = Math.max(...tiles.map(t => t.y)) + 24 - top;
    return stamp(left, top, width, height);
}

// Inclined beds break into broad splinters. Two different scales of fracture
// keep the fault lines running straight through the tile seams.
function rock(x, y, east, depth, foot) {
    const axis = east ? -x : x;
    const drift = (axis >> 3) + ((axis + 3 * y) >> 5);
    const bed = y - drift;
    const plate = (axis + (y >> 1) + (bed >> 4) * 11) & 31;
    const seam = (bed + (axis >> 5) * 7) & 15;
    const split = grain((axis + (y >> 1)) >> 5, bed >> 4);
    const crack = (plate + (seam >> 2) + (split >> 5)) & 31;
    if (foot <= 2) return cliff[foot === 1 ? 0 : 1];
    if (depth < 4) return cliff[depth === 0 ? 5 : 1];
    if (crack < 2 || seam === 0 || (seam === 15 && plate < 17)) return cliff[0];
    if (seam <= 2 && crack > 5) return cliff[east ? 3 : 5];
    if (seam === 3 && split < 64) return green[3];
    const flake = grain((axis - (y >> 1)) >> 2, bed >> 1);
    if ((flake < 21 && seam < 6) || (crack + (seam >> 1) === 10 && split < 56)) return cliff[east ? 2 : 4];
    if (flake > 215 && seam > 10) return cliff[1];
    const light = crack > 9 + (seam >> 1) && seam < 13;
    const bevel = crack === 2 || (plate > 18 && (seam + plate) % 17 < 2);
    return cliff[(east ? 1 : 2) + Number(light) + Number(bevel || split > 207)];
}

function coping(x, row, east) {
    const course = Math.floor((row + 1) / 6);
    const distance = x + 2048 + 7 * course;
    const offset = distance % 15;
    const size = grain(Math.floor(distance / 15), course);
    const tone = (east ? 4 : 6) - Number(size < 65);
    if (!row) return stone[offset === 0 || size < 24 ? 5 : 8];
    if (row === 3 || row === 11) return stone[2];
    if (row === 4 || row === 12) return slate[0];
    if (offset === 0 || row % 6 === 5) return stone[tone - 1];
    if (row % 6 === 0 || row === 1) return stone[tone + 1];
    return stone[tone];
}

const lawnAt = (a, b, site) => site === 'windmillKnoll' && (b < 25 || a < 258 || (a > 388 && b > 64));

function pavingStone(a, b, site) {
    const course = b >> 3;
    const run = a + (course & 1) * 8;
    const n = grain(run >> 4, course);
    const palette = site === 'windmillKnoll' ? paving : cool;
    const seam = (b & 7) === 0 || (run & 15) === 0;
    const bevel = (b & 7) === 1 || (run & 15) === 1;
    if (site === 'lighthouseHeadland') {
        // The stripe follows the principal approach, then turns toward the
        // keeper's door. The border is flush with the stone at every joint.
        const edge = Math.min(Math.abs(b - 383), a > 766 ? Math.abs(a - 832) : Infinity);
        if (edge > 17 && edge < 23 && a > 721 && b > 327 && b < 436) {
            if (edge > 21 || edge < 19) return stone[7];
            return seam ? gold[0] : slate[2];
        }
    }
    if (lawnAt(a, b, site)) {
        const tuft = grain(a >> 1, b >> 1);
        if (tuft < 240) return leaf[tuft < 45 ? 2 : 3 + (tuft >> 7)];
    }
    if (seam) return palette[n < 54 ? 1 : 2];
    return bevel ? palette[4] : n < 46 ? palette[2] : n > 206 ? stone[6] : palette[3];
}

// The head of a step is a horizontal surface, the toe a dark vertical
// riser. The back flights expose only their narrow nosings to this camera.
function tread(along, across, away, east) {
    const d = (away ? 32 - along : along) * 6 / 32;
    const step = Math.floor(d);
    const phase = d - step;
    const joint = (Math.floor(across) + 5 * step) % 16 === 0;
    if (across < 3 || across > 29) return stone[across < 1 || across > 31 ? 2 : 7];
    if (away) return phase < 0.45 ? stone[4] : stone[7];
    if (phase < 0.10) return stone[2];
    if (phase < 0.54) return stone[joint ? 5 : 7];
    if (phase < 0.66) return stone[8];
    return stone[(east ? 4 : 5) - Number(joint || phase > 0.9)];
}

// Sample the exact lattice at pixel centres. A stair column has two different
// heights at its endpoints. The adjacent plane is sampled on the shared edge,
// so the cheek stops at the next landing, even on a switchback.
function tile(p, registry, { x, y, tx, ty, surface }) {
    const plane = surface.plane16;
    const stair = surface.kind === 'stair';
    const away = plane[1] > 0 || plane[2] > 0;
    // A raised block's side corner is a bare vertical cut against the ground
    // beside it: without an arris it reads as a colour seam, not a corner.
    const corner = (nx, ny, a, b) => nx >= 0 && ny >= 0 && registry.aggregateHeightAt(nx, ny, 1, 1) < planeHeight(plane, a, b);
    const westCorner = !stair && corner(tx - 1, ty, 0, 1), eastCorner = !stair && corner(tx, ty - 1, 1, 0);
    for (let dx = -32; dx < 32; dx++) {
        const column = x + dx;
        const arris = (westCorner && dx < -30) || (eastCorner && dx > 29);
        const q = (dx + 0.5) / 32;
        const east = q > 0;
        const span = 16 * (1 - Math.abs(q));
        const a0 = Math.max(0, q), b0 = Math.max(0, -q);
        const a1 = 1 - b0, b1 = 1 - a0;
        const back = y - span - planeHeight(plane, a0, b0);
        const front = y + span - planeHeight(plane, a1, b1);
        const lip = Math.ceil(front - 0.5);
        const lower = registry.aggregateHeightAt(tx + Number(east), ty + Number(!east),
            a1 - Number(east), b1 - Number(!east));
        const bottom = Math.ceil(y + span - lower - 0.5);
        for (let row = Math.ceil(back - 0.5); row < lip; row++) {
            const t = (row + 0.5 - back) / (front - back);
            const a = 32 * (a0 + (a1 - a0) * t), b = 32 * (b0 + (b1 - b0) * t);
            let color;
            if (stair) color = plane[1] ? tread(a, b, away, true) : tread(b, a, away, false);
            else if (surface.walk) {
                // Paving is swept; only the lawn takes snow, over dormant turf.
                color = pavingStone(tx * 32 + a, ty * 32 + b, surface.route);
                if (p.snow && lawnAt(tx * 32 + a, ty * 32 + b, surface.route)) {
                    const tuft = leaf.indexOf(color);
                    if (snowCovers(p.snow, column, row)) color = snow[tuft >= 0 && tuft < 3 ? 2 : 3];
                    else if (tuft >= 0) color = dormant[Math.min(4, tuft)];
                }
            } else {
                const n = grain((column + 2 * row) >> 4, (row - (column >> 2)) >> 2);
                color = n < 51 ? green[3 + (n & 1)] : cliff[n < 112 ? 3 : 4];
                if (row === lip - 1 && bottom > lip) color = cliff[5];
                if (snowCovers(p.snow, column, row)) color = snow[row === lip - 1 ? 4 : n < 51 ? 2 : 3];
                else if (p.snow && n < 51) color = dormant[1 + (n & 1)];
            }
            p.dot(column, row, color);
        }
        for (let row = lip; row < bottom; row++) {
            const d = row - lip;
            let color;
            if (stair && d > 5) {
                // The top course rakes with the stairs. The supporting
                // blocks key horizontally into the abutment below it.
                const h = bottom - row, stagger = column + 8 * (h >> 3);
                const joint = (h & 7) === 0 || (stagger & 15) === 0;
                const tone = (east ? 4 : 5) - Number(grain(stagger >> 4, h >> 3) < 74);
                color = stone[d === 6 || h < 3 ? 2 : joint ? tone - 1 : (h & 7) === 7 ? tone + 1 : tone];
            } else if (surface.walk && d < (surface.route === 'windmillKnoll' ? 6 : 13)) {
                color = d === 0 && p.snow > 1 ? snow[east ? 3 : 4] : coping(column, d, east);
            } else color = d === 0 && p.snow > 1 ? snow[east ? 2 : 3] : rock(column, row, east, d, bottom - row);
            p.dot(column, row, arris ? cliff[0] : color);
        }
    }
}

// Planting is evergreen: snow caps each mass from its top, a row more per
// snow bucket (`p.snow`), and buries the flowers.
function vine(p, x, y, length, blossoms = flower) {
    for (let j = 0; j < length; j++) {
        const n = grain(x, j), w = Math.floor((length - j) / 6);
        const left = x + (j >> 3) + (n % (2 * w + 3)) - w - 1;
        p.block(left - 1, y + j, 4, 3, green[1]);
        p.block(left, y + j, 3, 2, green[3 + (n >> 6)]);
        p.dot(left, y + j, leaf[6]);
        if (j < p.snow) p.block(left - 1, y + j, 4, j ? 2 : 1, snow[j ? 2 : 4]);
        else if (n < 37 && !p.snow) {
            p.block(left + 1, y + j, 2, 2, blossoms[1]);
            p.dot(left + 1, y + j, blossoms[3]);
        }
    }
}

// Salt-tolerant shrubs in small windward clumps. Cool undersides and a
// broken rim of sunlit leaves separate them from the ochre rock.
function shrub(p, x, y, radius, blossoms = ivory) {
    for (let i = -radius; i <= radius; i++) {
        const n = grain(x + (i >> 1), y);
        const span = radius - Math.abs(i);
        const top = Math.floor(span * 0.63) + (n & 3);
        const bottom = -(span >> 2);
        for (let j = bottom; j <= top; j++) {
            const m = grain(x + i, y - (j >> 1));
            const tone = j < 0 ? 1 : j < top - 2 ? 2 + (m >> 7) : 4 + (m >> 7);
            const depth = top - j;
            p.dot(x + i, y - j, depth < p.snow ? snow[depth === 0 ? 4 : depth === p.snow - 1 ? 0 : i < 0 ? 3 : 2] : j === top ? leaf[5] : green[tone]);
        }
        if (n < 32 && !(i & 1) && !p.snow) {
            p.block(x + i, y - top - 4, 1, 5, green[3]);
            p.block(x + i - 1, y - top - 6, 3, 3, blossoms[1]);
            p.block(x + i, y - top - 6, 2, 2, blossoms[3]);
        }
    }
}

function pier(p, x, y, h, half, broken = false) {
    for (let i = -half; i <= half; i++) {
        const edge = Math.abs(i) === half;
        const dy = Math.abs(i) >> 1;
        const chip = broken ? grain(i >> 1, x) % 4 + ((i + half) >> 1) : 0;
        for (let j = dy; j <= h + half - dy - chip; j++) {
            let tone = i < 0 ? 6 : 4;
            const rise = j - dy;
            if (rise === 0 || edge || rise === 4 || rise === h - 5) tone = 2;
            else if (rise === 3 || rise === h - 2 || rise >= h - chip) tone = 8;
            else if (rise === h - 4 || rise % 8 === 0) tone--;
            p.dot(x + i, y - j, p.snow > 1 && j === h + half - dy - chip ? snow[i < 0 ? 4 : 3] : stone[tone]);
        }
    }
}

// Stone newels at each landing and paired oak handrails. The rail pitch
// follows the entire inclined plane, including the short return to the mill.
function rails(p, { x, y, surface }) {
    const [base, du, dv] = surface.plane16;
    const sign = du ? 1 : -1;
    for (const side of [1, 31]) {
        const startX = x - sign * side;
        const startY = y - 16 + (side >> 1) - base / 16;
        const rise = 16 - (du + dv) / 16;
        for (let i = 0; i <= 32; i++) {
            const px = startX + sign * i, py = startY + Math.round(rise * i / 32);
            if (i % 8 === 0) p.block(px - 1, py - 9, 2, 10, oak[1]);
            p.block(px, py - 11, 1, 4, oak[0]);
            p.dot(px, py - 11, oak[3]);
            p.dot(px, py - 10, gold[0]);
        }
        for (const end of [0, 1]) {
            const px = startX + sign * end * 32, py = startY + end * rise;
            pier(p, px, py + 1, 13, 3);
            p.block(px - 1, py - 15, 3, 2, gold[0]);
            p.dot(px - 1, py - 15, gold[2]);
        }
    }
}

// Four-lobed rose set into the limestone. Flatten the north-south axis to
// half the east-west width, as on the rest of the belvedere floor.
function compass(p, cx, cy) {
    for (let x = -26; x <= 26; x++) for (let y = -13; y <= 13; y++) {
        const u = Math.abs(x), v = Math.abs(2 * y);
        const r = Math.hypot(u, v);
        if (r > 26) continue;
        let color = r >= 24 ? slate[1] : r >= 22 ? gold[1] : stone[7];
        if (Math.abs(u - v) <= 2 && r < 21) color = jade[0];
        if (Math.max(u, v) + 4 * Math.min(u, v) <= 22) color = x * y < 0 ? slate[2] : slate[1];
        if (r < 5) color = r < 3 ? gold[2] : gold[0];
        p.dot(cx + x, cy + y, color);
    }
}

// A pair of open arches. Each intrados steps into shade under radial
// voussoirs. Only the springers remain on the sea-facing return.
function belvedere(p, x, y) {
    compass(p, x, y);
    for (let i = 0; i < 57; i++) {
        const px = x - 56 + i, py = y - (i >> 1);
        const u = i % 28 - 14;
        const inner = Math.floor(Math.sqrt(Math.max(0, 121 - u * u)));
        const outer = Math.floor(Math.sqrt(Math.max(0, 225 - u * u)));
        for (let j = 0; j <= 20; j++) {
            if (j < inner) continue;
            const angle = Math.round(Math.atan2(u, j) * 23);
            let color = j === inner ? slate[0] : j < inner + 3 ? stone[3]
                : j <= outer + 2 ? stone[angle % 6 === 0 ? 3 : u < 0 ? 6 : 7] : stone[4];
            if (j >= 18) color = stone[j === 20 ? 8 : j === 19 ? 6 : 2];
            if (j === 20 && grain(px >> 1, 18) < 58) continue;
            p.dot(px, py - 21 - j, color);
        }
    }
    for (const i of [0, 28, 56]) pier(p, x - 56 + i, y - (i >> 1) + 2, 25, 5);
    for (const [i, h] of [[13, 23], [35, 14], [55, 20]]) {
        pier(p, x + i, y - 26 + (i >> 1), h, 5, true);
    }
    vine(p, x - 54, y - 42, 23, ivory);
    vine(p, x - 10, y - 65, 14, ivory);
    vine(p, x + 14, y - 39, 16);
}

// A windswept pine rooted in the inaccessible rock above the spring.
function pine(p, x, y) {
    for (let j = 0; j < 36; j++) {
        const lean = Math.floor(j * j / 92);
        p.block(x - 3 + lean, y - j, j < 7 ? 7 : 5, 1, oak[0]);
        p.block(x - 2 + lean, y - j, 2, 1, oak[2]);
        if (j > 14) p.block(x - (j - 14), y - j, 4, 2, oak[1]);
    }
    for (const [dx, dy, radius] of [[-15, -31, 12], [0, -36, 16], [19, -35, 11], [11, -44, 14], [26, -42, 8]]) {
        for (let i = -radius; i <= radius; i++) {
            const halfway = Math.floor(Math.sqrt(radius * radius - i * i) * 0.54);
            const cap = -halfway - grain((i + dx) >> 1, dy) % 3;
            for (let j = cap; j <= halfway; j++) {
                const n = grain((dx + i) >> 2, (dy + j + (i >> 2)) >> 1);
                const tone = j <= cap + 1 ? 6 : j > 3 ? 1 : j > 0 ? 2 : 4;
                const depth = j - cap;
                p.dot(x + dx + i, y + dy + j, depth < p.snow + Number(p.snow > 0)
                    ? snow[depth < 2 ? (i < 0 ? 4 : 3) : 2] : green[tone + Number(n < 100)]);
            }
        }
    }
}

// Run a low perforated parapet along a projected edge, leaving the stair
// mouths open. A chipped cap and isolated flowers soften the regular bays.
function parapet(p, x, y, sign, length, planted = true) {
    for (let i = 0; i < length; i++) {
        const px = x + sign * i, py = y + (i >> 1);
        const chip = grain(px >> 1, y) < 33;
        p.block(px, py - 2, 1, 4, stone[3]);
        p.dot(px, py - 2, stone[7]);
        if ((i & 7) < 3) p.block(px, py - 8, 1, 6, stone[(i & 7) === 0 ? 6 : 4]);
        p.block(px, py - 10, 1, 3, stone[3]);
        p.dot(px, py - 10, p.snow > 1 ? snow[sign > 0 ? 4 : 3] : stone[chip ? 6 : 8]);
        if (planted && i % 43 === 9) vine(p, px, py - 3, 13 + (i % 14));
    }
    for (let i = 0; i <= length; i += 32) pier(p, x + sign * i, y + (i >> 1) + 1, 13, 4);
}

function details(p, registry, site, tiles) {
    // Coordinate pairs are on the same 32 px lattice as the paths. Project
    // the anchor of each group from the supporting tile, including the two
    // different ledges at the head of the mill road.
    const at = (tx, ty) => projectSurface(tx, ty, registry.aggregateHeightAt(tx, ty));
    if (site === 'westSeaCliffs') {
        const deck = at(0, 12), peak = at(0, 16);
        belvedere(p, deck.x, deck.y + 16);
        parapet(p, deck.x - 60, deck.y + 16, 1, 32);
        pine(p, peak.x - 4, peak.y + 3);
        shrub(p, peak.x - 12, peak.y + 4, 12);
        shrub(p, peak.x + 4, peak.y + 7, 8, flower);
        for (const ty of [14, 17, 18, 20, 21]) {
            const ledge = at(0, ty);
            shrub(p, ledge.x - 9, ledge.y + 2, 8 + ty % 5);
        }
        vine(p, peak.x + 11, peak.y + 6, 17);
        vine(p, peak.x - 19, peak.y + 6, 11, ivory);
    } else if (site === 'windmillKnoll') {
        const road = at(11, 2), spur = at(14, 0);
        for (const [tx, ty, radius] of [[7, 1, 10], [9, 3, 14], [11, 0, 12], [12, 0, 17], [13, 0, 13], [14, 0, 9]]) {
            const edge = at(tx, ty);
            shrub(p, edge.x - 6, edge.y - 3, radius, tx % 2 ? flower : ivory);
        }
        parapet(p, road.x - 30, road.y, 1, 96);
        parapet(p, spur.x + 30, spur.y, -1, 32, false);
        vine(p, road.x + 41, road.y + 32, 28, ivory);
        vine(p, road.x + 46, road.y + 35, 16, ivory);
        vine(p, spur.x + 18, spur.y + 5, 17);
    } else {
        const walk = at(24, 13), cape = at(29, 8), quay = at(27, 13);
        for (const tx of [23, 24, 25]) {
            const edge = at(tx, 10);
            shrub(p, edge.x + 8, edge.y - 9, 13, tx === 24 ? flower : ivory);
        }
        parapet(p, walk.x - 30, walk.y, 1, 64);
        parapet(p, cape.x + 30, cape.y, -1, 160);
        parapet(p, quay.x - 30, quay.y, 1, 64);
        for (const i of [8, 32, 93, 140]) vine(p, cape.x + 30 - i, cape.y + (i >> 1), 15 + i % 17, ivory);
        vine(p, walk.x + 19, walk.y + 22, 25);
    }
    for (const t of tiles) if (t.surface.kind === 'stair') rails(p, t);
}

export function highlandSteps(registry, blit, snowBucket = 0) {
    if (registry?.revision !== VILLAGE_TERRAIN_REVISION) return [];
    const steps = [];
    for (const site of HIGHLAND_ROUTES) {
        const tiles = registry.surfaces.filter(s => s.route === site).map(surface => {
            const { tx, ty } = tileCoords(surface.tile);
            return { surface, tx, ty, ...projectSurface(tx, ty), height: planeHeight(surface.plane16) };
        }).sort((a, b) => a.y - b.y);
        if (!tiles.length) continue;
        let layer;
        steps.push(() => { layer = patch(tiles); layer.snow = snowBucket; });
        for (let first = 0; first < tiles.length; first += 6) {
            steps.push(() => {
                for (let i = first; i < Math.min(tiles.length, first + 6); i++) tile(layer, registry, tiles[i]);
            });
        }
        steps.push(() => details(layer, registry, site, tiles), () => {
            blit(layer);
            layer = null;
        });
    }
    return steps;
}
