// Detail passes over the ground planes, from paving joints to seasonal vegetation and shore debris.

import { MAP_SIZE, TILE_WIDTH, TILE_HEIGHT } from '../../config/constants.js';
import {
    COLOR_TEXEL_W, HALF_W, HALF_H, SD_SCALE, diamondSpan, STOP_MASK, KERB_MASK, S_GRASS, S_SAND, S_DIRT, S_ROAD,
    S_PLAZA, S_FLAG, S_GRAVEL, S_CINDER, S_EARTH, hexRgb, ramp, DIRT, ROAD, PLAZA, PLAZA_COOL, CINDER, SAND,
    FOLIAGE, GROUND_TURF, groundTurfFor, turfAt, turfAtTexel, isPavingSurface, BAYER, hash2, vnoise, subSample,
    seasonPatchGrid, runs, bilin, CROWN_DIST_SCALE, CROWN_REACH,
} from './GroundInputs.js';

const STONE = ramp('stone');
const TIMBER = ramp('timber');
const OCHRE = ramp('clothOchre');
const LEAF = ramp('leafAutumn');
const BLOSSOM = ramp('blossom');
const WILLOW_GOLD = ramp('willowGold');
const BLOSSOM_IVORY = ramp('blossomIvory');

// Every non-turf land surface a blade can overhang.
const isPath = (s) => s !== 255 && s !== S_GRASS && s !== S_SAND;

const FOREST_ZONE = 0.45;

const creaseBreaks = () => runs('crease', 5, 9, 1611);
const bladeAnchors = () => runs('blade', 5, 7, 1621);
const duneAnchors = () => runs('dune', 7, 11, 1631);
const pebbleRuns = () => runs('pebble', 9, 15, 1641);
// The wrack line's dashes: 2–4 px every 7–15 px, 1 drift timber, 2 weed.
let wrackCache = null;
function wrackDashes() {
    if (wrackCache) return wrackCache;
    const cols = MAP_SIZE * TILE_WIDTH;
    wrackCache = new Uint8Array(cols + 16);
    for (let k = 0, x = 0; x < wrackCache.length; k++) {
        const period = 7 + Math.floor(hash2(k, 0, 1651) * 9);
        const dash = 2 + Math.floor(hash2(k, 1, 1651) * 3);
        const tone = hash2(k, 2, 1651) < 0.5 ? 1 : 2;
        for (let j = 0; j < dash && x + j < wrackCache.length; j++) wrackCache[x + j] = tone;
        x += period;
    }
    return wrackCache;
}

// ---- W1.1 paving details ----------------------------------------------------

// The joints where the plaza meets other stone (the 1-row ROAD[0] joint
// where it runs over a road, a 1-stop darker course elsewhere), moss in the
// mortar crosses, slag pebbles on the cinder yard and pebbles in the earth.
export function* drawPavingDetails({ cols, rows, surfaces, stepBuf, put, due, moss, season }) {
    const otherPaving = (s) => s !== S_PLAZA && isPavingSurface(s);
    for (let row = 1; row < rows - 1; row++) {
        if (due()) yield;
        const span = diamondSpan(row, cols);
        const cEnd = Math.min(cols - 2, span[1]);
        for (let col = Math.max(1, span[0]); col <= cEnd; col++) {
            const i = row * cols + col;
            const s = surfaces[i];
            if (s === S_PLAZA) {
                if (stepBuf[i] & KERB_MASK) continue;
                const below = surfaces[i + cols];
                const roadBelow = otherPaving(below);
                if (roadBelow || otherPaving(surfaces[i - cols]) || otherPaving(surfaces[i - 1]) || otherPaving(surfaces[i + 1])) {
                    put(col, row, roadBelow ? ROAD[0] : PLAZA[Math.max(0, (stepBuf[i] & STOP_MASK) - 1)]);
                }
            } else if (s === S_CINDER) {
                if (hash2(col, row, 1951) < 1 / 40) {
                    put(col, row, CINDER[1]);
                    if (surfaces[i - cols] === S_CINDER) put(col, row - 1, CINDER[3]);
                }
            } else if (s === S_EARTH) {
                if (hash2(col, row, 1953) < 1 / 60) {
                    put(col, row, SAND[2]);
                    if (surfaces[i + cols] === S_EARTH) put(col, row + 1, DIRT[0]);
                }
            }
        }
    }
    const lichen = season === 'winter' ? [FOLIAGE[1], FOLIAGE[1]] : [FOLIAGE[1], FOLIAGE[2]];
    for (let m = 0; m < moss.length; m += 2) {
        const i = moss[m];
        const col = i % cols;
        const row = (i - col) / cols;
        put(col, row, lichen[0]);
        if (moss[m + 1] && isPavingSurface(surfaces[i + 1])) put(col + 1, row, lichen[1]);
    }
}

// ---- living ground (5.1 seasons, 5.4 micro-detail) ------------------------

// Two-pass 5-10-11 chamfer distance from every grass or sand texel to the
// nearest paved or trodden texel. A 1×1 texel is not square on the ground
// plane (it is ½ × 1 in row units), so a column step weighs CHAMFER_A_X = 5,
// a row step CHAMFER_A_Y = 10 and a diagonal CHAMFER_B = 11 (≈ Euclidean on
// the 2:1 lattice, in tenths of a row). Water and off-map texels are not
// sources. Uint8, saturating at 255 (no reader looks past MEADOW_OPEN).
const CHAMFER_A_X = 5;
const CHAMFER_A_Y = 10;
const CHAMFER_B = 11;
export const GROUND_CHAMFER = Object.freeze({ A_X: CHAMFER_A_X, A_Y: CHAMFER_A_Y, B: CHAMFER_B });
export function* chamferToPaths(cols, rows, surfaces, due) {
    const far = 255;
    const d = new Uint8Array(cols * rows);
    yield;
    for (let row = 0; row < rows; row++) {
        if (due()) yield;
        for (let i = row * cols, end = i + cols; i < end; i++) {
            const s = surfaces[i];
            d[i] = s === S_GRASS || s === S_SAND || s === 255 ? far : 0;
        }
    }
    yield;
    for (let row = 0; row < rows; row++) {
        if (due()) yield;
        const base = row * cols;
        const span = diamondSpan(row, cols);
        const cEnd = span[1];
        for (let col = span[0]; col <= cEnd; col++) {
            const i = base + col;
            let v = d[i];
            if (v === 0) continue;
            if (col > 0 && d[i - 1] + CHAMFER_A_X < v) v = d[i - 1] + CHAMFER_A_X;
            if (row > 0) {
                if (d[i - cols] + CHAMFER_A_Y < v) v = d[i - cols] + CHAMFER_A_Y;
                if (col > 0 && d[i - cols - 1] + CHAMFER_B < v) v = d[i - cols - 1] + CHAMFER_B;
                if (col < cols - 1 && d[i - cols + 1] + CHAMFER_B < v) v = d[i - cols + 1] + CHAMFER_B;
            }
            d[i] = v;
        }
    }
    for (let row = rows - 1; row >= 0; row--) {
        if (due()) yield;
        const base = row * cols;
        const span = diamondSpan(row, cols);
        const cStart = span[0];
        for (let col = span[1]; col >= cStart; col--) {
            const i = base + col;
            let v = d[i];
            if (v === 0) continue;
            if (col < cols - 1 && d[i + 1] + CHAMFER_A_X < v) v = d[i + 1] + CHAMFER_A_X;
            if (row < rows - 1) {
                if (d[i + cols] + CHAMFER_A_Y < v) v = d[i + cols] + CHAMFER_A_Y;
                if (col < cols - 1 && d[i + cols + 1] + CHAMFER_B < v) v = d[i + cols + 1] + CHAMFER_B;
                if (col > 0 && d[i + cols - 1] + CHAMFER_B < v) v = d[i + cols - 1] + CHAMFER_B;
            }
            d[i] = v;
        }
    }
    return d;
}

// W2.4 (spec 02 §4.13) — the autumn dry-patch threshold outside the crowns:
// about 32 % of the open meadow lies on the dry turf.
export const AUTUMN_DRY_PATCH_ON = 0.58;

// Litter colours (leafAutumn stops) by the crown above: russet oaks and
// scarlet maples drop russet, ochre oaks gold, turning oaks a mix, willows,
// birches and poplars straw gold.
const LITTER = Object.freeze({
    russet: [LEAF[0], LEAF[1], LEAF[2]],
    ochre: [LEAF[3], LEAF[4], LEAF[1]],
    turning: [LEAF[1], LEAF[3], LEAF[4], LEAF[2]],
    willow: [LEAF[3], LEAF[4]],
    mould: [DIRT[0], LEAF[0]],
});
const NEEDLES = [TIMBER[2], DIRT[1], DIRT[0]];
// The verge (plan 5.4): tufts rooted 2–6 rows from a path, blades 1–3
// texels above the root row. Distances keep their world meaning on the 1×1
// lattice through CHAMFER_A_Y (one row).
const VERGE_NEAR = 2 * CHAMFER_A_Y;
const VERGE_FAR = 6 * CHAMFER_A_Y;
const MEADOW_OPEN = 12 * CHAMFER_A_Y;
// W1.1 — the verge's blade share: the mown tufts (drawTufts) now share the
// verge, and a 1×1 blade is one px wide.
const VERGE_SHARE = 0.55;
// Verge colours per season on a turf set `T` (spring's tips on its fresh
// flush, `T.fresh`): blade stem and tip, and the
// seed tufts' heads [lower, upper] (none in spring; brown dead heads, rarer,
// in winter).
function vergeStyle(season, T) {
    if (season === 'spring') return { stem: T.grass[3], tip: T.fresh[4], head: null, seeds: 0 };
    if (season === 'autumn') return { stem: T.dry[2], tip: T.dry[4], head: [DIRT[2], DIRT[4]], seeds: 0.6 };
    if (season === 'winter') return { stem: T.dry[1], tip: T.dry[3], head: [DIRT[1], DIRT[3]], seeds: 0.3 };
    return { stem: T.grass[3], tip: T.grass[4], head: [SAND[1], SAND[3]], seeds: 0.6 };
}
// Seed tufts as [column offset, blade height, head texels] from the root
// texel: two or three blades from one root; the tallest carries a two-texel
// head and one neighbour a single head touching it, so seeds read as one
// small cluster per tuft instead of single flecks.
const SEED_TUFTS = Object.freeze([
    [[-1, 2, 0], [0, 3, 2], [1, 2, 1]],
    [[-1, 2, 1], [0, 3, 2], [1, 1, 0]],
    [[0, 3, 2], [1, 2, 1]],
    [[-1, 1, 0], [0, 2, 1], [1, 3, 2]],
]);

// True when (col, row) is the one hashed candidate texel of its w×h cell:
// clustered marks (tufts, leaf clumps, petals) sit on a jittered grid, so they
// never pile up into noise or leave long gaps.
function cellCandidate(col, row, w, h, salt) {
    const cx = Math.floor(col / w);
    const cy = Math.floor(row / h);
    return col === cx * w + Math.floor(hash2(cx, cy, salt) * w)
        && row === cy * h + Math.floor(hash2(cx, cy, salt + 1) * h);
}

// BI-2 — autumn litter deepens as the crowns empty: under a crown it lies at
// LITTER_FIRST of the full drop through the turning weeks, rising with the
// species' shed share (the BI-2 stage) to the full drop once it is bare.
const LITTER_FIRST = 0.25;
function litterShare(tree, phenology) {
    const shed = phenology?.shed?.[tree.species];
    return Number.isFinite(shed) ? LITTER_FIRST + (1 - LITTER_FIRST) * shed : 1;
}

function litterFor(tree, season) {
    if (season === 'winter') return LITTER.mould;
    if (tree.species === 'willow' || tree.species === 'birch' || tree.species === 'poplar') return LITTER.willow;
    if (tree.species === 'maple') return LITTER.russet;
    return tree.variant === 1 ? LITTER.russet : tree.variant === 2 ? LITTER.ochre : LITTER.turning;
}

// Fallen leaves and petals lie in small clumps of two to four texels, one
// colour per clump with a darker underside texel.
const CLUMPS = Object.freeze([
    [[0, 0], [1, 0]],
    [[0, 0], [1, 0], [0, -1]],
    [[0, 0], [1, 0], [1, 1]],
    [[-1, 0], [0, 0], [0, -1], [1, 0]],
]);

export function* drawLivingGround(r, { cols, rows, x0, y0, surfaces, aoBuf, stepBuf, put, season, crowns, edge, due, turf = groundTurfFor(season) }) {
    const winter = season === 'winter';
    const autumn = season === 'autumn';
    const spring = season === 'spring';
    // W2.4 — the verge style of each turf set this bake lays.
    const styles = new Map([[turf.primary, vergeStyle(season, turf.primary)]]);
    if (turf.alt) styles.set(turf.alt, vergeStyle(season, turf.alt));
    // BI-2 — the woods' weekly stage: the litter's shed shares, and whether
    // the spring blossom is out.
    const phenology = r._terrainPhenology || null;
    const blossom = phenology?.blossom ?? true;
    const patchGrid = season !== 'summer' ? seasonPatchGrid(spring ? 1310 : 1311) : null;
    // W2.4 — autumn's dry patches reach about a third of the open meadow
    // (AUTUMN_DRY_PATCH_ON, was 0.70).
    const patchOn = autumn ? AUTUMN_DRY_PATCH_ON : spring ? 0.66 : 0.8;
    let T = turf.primary;
    let style = styles.get(T);

    // A blade rising `tall` texels (base included); a tall blade throws its
    // root shadow one texel down-light (screen right).
    const blade = (col, row, tall, stem, tip) => {
        put(col, row, T.grass[0]);
        if (tall > 2) put(col + 1, row, T.grass[0]);
        for (let k = 1; k < tall; k++) put(col, row - k, k === tall - 1 ? tip : stem);
    };
    // A seed tuft rooted at (col, row): its blades and their heads.
    const seedTuft = (col, row, pick) => {
        for (const [dx, h, head] of SEED_TUFTS[Math.floor(pick * SEED_TUFTS.length)]) {
            blade(col + dx, row, h + 1, style.stem, head ? style.stem : style.tip);
            if (head) put(col + dx, row - h - 1, style.head[0]);
            if (head > 1) put(col + dx, row - h - 2, style.head[1]);
        }
    };
    // A clump of fallen leaves or petals.
    const clump = (col, row, pick, c, under) => {
        const shape = CLUMPS[Math.floor(pick * CLUMPS.length)];
        shape.forEach(([dx, dy], k) => put(col + dx, row + dy, k === 0 && under ? under : c));
    };

    for (let row = 4; row < rows - 1; row++) {
        if (due()) yield;
        const sy = y0 + row + 0.5;
        const span = diamondSpan(row, cols);
        const cEnd = Math.min(cols - 2, span[1]);
        for (let col = Math.max(1, span[0]); col <= cEnd; col++) {
            const i = row * cols + col;
            if (surfaces[i] !== S_GRASS) continue;
            const sx = x0 + col + 0.5;
            const e = edge[i];
            const cd = crowns.dist[i] / CROWN_DIST_SCALE;
            const tree = cd < CROWN_REACH ? crowns.trees[crowns.owner[i]] : null;
            const ao = aoBuf[i];
            if (turf.alt) {
                T = turfAt(turf, sx / TILE_WIDTH + sy / TILE_HEIGHT, sy / TILE_HEIGHT - sx / TILE_WIDTH, col, row);
                style = styles.get(T);
            }

            // Seasonal patches away from the crowns: autumn dry grass, a
            // sparser dormant set in winter, spring's fresh flush.
            if (patchGrid && cd > 1.2) {
                const n = subSample(patchGrid, sx / TILE_WIDTH + sy / TILE_HEIGHT, sy / TILE_HEIGHT - sx / TILE_WIDTH)
                    + BAYER[(row & 1) * 2 + (col & 1)] * 0.3;
                if (n > patchOn) put(col, row, (spring ? T.fresh : T.dry)[stepBuf[i] & STOP_MASK]);
            }

            // The unmown verge along every path: blades densest at the path's
            // edge and thinning inward in longer and shorter stretches, each
            // a lit stroke over a dark root texel; seed heads only in seed
            // tufts, on a jittered 12×4 grid inside patches of the band. Under
            // a crown the verge keeps its blades in shade colours. A grass
            // sliver too narrow to reach the band carries blades along its
            // ridge (its texels farthest from paving).
            const inBand = e >= VERGE_NEAR && e <= VERGE_FAR;
            const ridge = !inBand && e >= CHAMFER_A_X && e < VERGE_NEAR
                && edge[i - 1] <= e && edge[i + 1] <= e && edge[i - cols] <= e && edge[i + cols] <= e;
            if (inBand || ridge) {
                const inward = ridge ? 0 : (e - VERGE_NEAR) / (VERGE_FAR - VERGE_NEAR);
                const shaded = Boolean(tree) && cd < 1;
                if (style.head && !shaded && cellCandidate(col, row, 12, 4, 1213)
                    && vnoise(sx / 40, sy / 20, 1218) > 0.45
                    && hash2(col, row, 1207) < style.seeds * (1 - inward * 0.5)) {
                    seedTuft(col, row, hash2(col, row, 1202));
                    continue;
                }
                const h = hash2(col, row, 1201);
                if (h < 0.36 * VERGE_SHARE) {
                    const band = vnoise(sx / 60, sy / 30, 1206);
                    if (h < (ridge ? 0.35 : (0.12 + band * 0.18) * (1 - inward * 0.5)) * VERGE_SHARE) {
                        const tall = 2 + Math.floor(hash2(col, row, 1202) * 3);
                        if (shaded) blade(col, row, tall, T.grass[2], T.grass[3]);
                        else blade(col, row, tall, style.stem, style.tip);
                        continue;
                    }
                }
            }

            if (tree && cd < 1) {
                // Under a crown: litter by season, then needles, twigs, moss.
                // The evergreen world ash sheds no seasonal litter: twigs and
                // moss all year.
                const h = hash2(col, row, 1201);
                const pick = hash2(col, row, 1202);
                const near = 1 - cd;
                const drift = 0.6 + 0.8 * vnoise(sx / 14, sy / 7, 1203);
                if (tree.species === 'pine') {
                    if (h < (near + 0.1) * 0.32 * drift) {
                        put(col, row, NEEDLES[Math.floor(pick * NEEDLES.length)]);
                        if (pick > 0.6) put(col + 1, row, NEEDLES[0]);
                    }
                    continue;
                }
                if ((autumn || winter) && tree.species !== 'ash' && cellCandidate(col, row, 6, 2, 1214)) {
                    if (h < near ** 1.2 * (autumn ? 1.1 * litterShare(tree, phenology) : 0.3) * drift) {
                        const litter = litterFor(tree, season);
                        const k = Math.floor(pick * litter.length);
                        clump(col, row, hash2(col, row, 1215), litter[k], litter[Math.max(0, k - 1)]);
                    }
                    continue;
                }
                if (spring && blossom && tree.species === 'oak' && tree.variant === 2 && cellCandidate(col, row, 6, 2, 1216)) {
                    if (h < near * 0.85 * drift) clump(col, row, hash2(col, row, 1215), BLOSSOM[3], BLOSSOM[2]);
                    continue;
                }
                const q = hash2(col, row, 1205);
                if (q < 0.01) {
                    put(col, row, TIMBER[1]);
                    put(col + 1, row + (pick > 0.5 ? 1 : -1), TIMBER[2]);
                } else if (q < 0.03) {
                    put(col, row, FOLIAGE[2]);
                    put(col + 1, row, FOLIAGE[3]);
                }
                continue;
            }
            if (tree && autumn && tree.species !== 'pine' && tree.species !== 'ash' && cellCandidate(col, row, 6, 2, 1214)) {
                const h = hash2(col, row, 1201);
                if (h < (CROWN_REACH - cd) * 0.25 * litterShare(tree, phenology)) {
                    // A few leaves blown past the drop zone.
                    const litter = litterFor(tree, season);
                    const pick = hash2(col, row, 1202);
                    put(col, row, litter[Math.floor(pick * 2)]);
                    put(col + 1, row, litter[Math.floor(pick * 2)]);
                    continue;
                }
            }

            if (ao > 20 && ao < 110) {
                // Weeds at wall and prop bases, in clumps; in winter a dead
                // stalk pair, never a lone brown fleck.
                const h = hash2(col, row, 1201);
                if (h < 0.06 && h < (vnoise(sx / 40, sy / 20, 1212) > 0.45 ? 0.06 : 0.012)) {
                    put(col, row, FOLIAGE[1]);
                    put(col, row - 1, winter ? DIRT[2] : FOLIAGE[2]);
                    if (hash2(col, row, 1202) > 0.5 || winter) put(col + 1, row - 1, winter ? DIRT[3] : FOLIAGE[3]);
                }
            } else if (e > MEADOW_OPEN && ao === 0 && !tree && !winter) {
                // Rare meadow pockets: daisies (seed tufts in autumn) where a
                // low-frequency mask opens, clover drifts where it closes.
                // Spring opens more pockets.
                const h = hash2(col, row, 1201);
                if (h >= 0.085) continue;
                const pocket = vnoise(sx / 110, sy / 55, 1208);
                const open = spring ? 0.58 : 0.66;
                if (pocket > open && h < (pocket - open) * 0.2) {
                    const pick = hash2(col, row, 1202);
                    put(col, row, T.grass[1]);
                    put(col, row - 1, autumn ? DIRT[4] : pick > 0.85 ? OCHRE[1] : SAND[4]);
                } else if (pocket < 0.22 && h < 0.012) {
                    put(col, row, T.grass[2]);
                    put(col + 1, row, T.grass[3]);
                    put(col, row - 1, T.grass[3]);
                }
            }
        }
    }
}

// ---- decals ---------------------------------------------------------------

const BLOOMS = {
    summer: [hexRgb('#d8cf9c'), OCHRE[1], hexRgb('#b56a8a'), hexRgb('#8a74b8')],
    spring: [hexRgb('#e3d7c4'), hexRgb('#c98aa3'), hexRgb('#d8cf9c'), hexRgb('#a893c9')],
    autumn: [OCHRE[0], hexRgb('#a4563a'), OCHRE[1], DIRT[3]],
    winter: [],
};

// X-6 / OA-T3 — the inline stamp tables (rows top → bottom, every row the
// stamp's width; the anchor is the bottom-left texel). Tufts: `.` none, `r`
// root R[k − 2], `m` R[k], `t` R[k + 1], `l` lit crescent R[k + 2], on the
// anchor's grass ramp and stop k.
export const TUFTS = Object.freeze({
    T5a: Object.freeze(['..t..', '.lm.t', 'rmmmr']),
    T6a: Object.freeze(['...t..', '.t.l..', '.mlm.t', 'rmmmmr']),
    T7a: Object.freeze(['..t..t.', '.tl.lm.', '.mmmmm.', 'rrmmmrr']),
    T7b: Object.freeze(['....t..', '.t..l..', '.l.mm.t', 'mmmmmlm', 'rrmmmrr']),
    T8a: Object.freeze(['...t....', '.t.l..t.', '.lmm.lm.', 'mmmmmmmt', 'rrrmmrrr']),
    T9a: Object.freeze(['..t...t..', '.tl..lm.t', '.mm.mmm.m', 'mmmmmmmmm', 'rrrmmmrrr']),
});
// Shrubs: `s` GRASS[0] contact, `1`..`4` FOLIAGE[n], `f` a bloom where the
// shrub stands by a flower bed (else FOLIAGE[3]).
export const SHRUBS = Object.freeze({
    bramble: Object.freeze(['...43.4..', '.3443343.', '2232f2322', '112121121', '.sssssss.']),
    fern: Object.freeze(['...4...', '.4.3.4.', '.32323.', '2122212', '.sssss.']),
    clover: Object.freeze(['.3f3..', '23432.', 's1121s']),
});
// OA-T3 grass → path blades: blade heights per column (0 = gap), each
// rising from the turf's first row onto the path above.
export const EDGE_BLADES = Object.freeze({
    G1: Object.freeze([1, 0, 2]),
    G2: Object.freeze([2, 1, 0, 1]),
    G3: Object.freeze([1, 3, 1, 0, 2]),
    G4: Object.freeze([0, 2, 0, 1, 3, 1]),
    G5: Object.freeze([2, 0, 1, 0, 2, 0, 1]),
    G6: Object.freeze([3, 1, 0]),
    G7: Object.freeze([1, 1, 2, 0, 1]),
    G8: Object.freeze([2, 3, 2, 1]),
    G9: Object.freeze([0, 1, 0, 2, 0, 3, 1]),
    G10: Object.freeze([1, 2, 1]),
});
const BLADES_SMALL = [EDGE_BLADES.G1, EDGE_BLADES.G2, EDGE_BLADES.G6, EDGE_BLADES.G10];
const BLADES_MID = [EDGE_BLADES.G3, EDGE_BLADES.G7];
const BLADES_LARGE = [EDGE_BLADES.G4, EDGE_BLADES.G5, EDGE_BLADES.G8, EDGE_BLADES.G9];

// Paints a tuft stamp with its bottom-left texel at (col, row) onto grass
// (and the strand, for a dune tuft). `sites` (W2.4 dew): an array that
// collects the texel index of every tip (`t`) and lit (`l`) texel written.
function stampTuft(ctx, stamp, col, row, R, k, mirror, onSand = false, sites = null) {
    const { cols, rows, surfaces, put } = ctx;
    const H = stamp.length;
    const W = stamp[0].length;
    const top = row - H + 1;
    for (let y = 0; y < H; y++) {
        const line = stamp[y];
        const rr = top + y;
        if (rr < 0 || rr >= rows) continue;
        for (let x = 0; x < W; x++) {
            const ch = line[mirror ? W - 1 - x : x];
            if (ch === '.') continue;
            const cc = col + x;
            if (cc < 0 || cc >= cols) continue;
            const under = surfaces[rr * cols + cc];
            if (under !== S_GRASS && !(onSand && under === S_SAND)) continue;
            const s = ch === 'r' ? Math.max(0, k - 2) : ch === 'm' ? k : ch === 't' ? Math.min(4, k + 1) : Math.min(4, k + 2);
            put(cc, rr, R[s]);
            if (sites && (ch === 't' || ch === 'l')) sites.push(rr * cols + cc);
        }
    }
}

// The grass ramp a stamp at tile (tx, ty) takes: its turf set's dry, lush or
// plain ramp by the district warmth drift.
function grassRampAt(drift, tx, ty, T = GROUND_TURF.summer) {
    const warm = bilin(drift.warm, tx, ty);
    return warm > 0.42 ? T.dry : warm < -0.42 ? T.lush : T.grass;
}

// W2.4 (spec 02 §4.13) — spring's hedgerow blossom on the bramble shrubs:
// while the blossom is out, this share of a bramble's lit leaf texels (`4`)
// flower `blossomIvory[3]` and this share of its mid leaves (`3`)
// `blossomIvory[2]`, in hashed specks.
const HEDGE_IVORY_LIT = 0.45;
const HEDGE_IVORY_MID = 0.18;
// W2.4 — autumn bank reeds: a willow-gold stalk over a dark foliage base, a
// timber-brown cattail head.
const REED_AUTUMN = Object.freeze({ base: FOLIAGE[1], mid: WILLOW_GOLD[3], tip: WILLOW_GOLD[5], head: TIMBER[1] });

// W2.4 (spec 02 §4.10) — the dawn dew's sites: the sunlit tufts' tip (`t`)
// and lit (`l`) texels, kept at DEW_SITE_SHARE by a fixed hash and capped at
// DEW_SITE_CAP, as world px pairs (`groundField.dewSites`).
export const DEW_SITE_SHARE = 0.125;
export const DEW_SITE_CAP = 8192;

export function* drawDecals(r, ctx) {
    const { cols, rows, x0, y0, surfaces, sdBuf, aoBuf, put, season, due } = ctx;
    const turf = ctx.turf || groundTurfFor(season);
    const turfOf = (i) => turfAtTexel(turf, x0, y0, i % cols, Math.floor(i / cols));
    const hedgeBlossom = season === 'spring' && (ctx.phenology?.blossom ?? true);
    const texelAt = (tx, ty) => {
        const sx = (tx - ty) * HALF_W;
        const sy = (tx + ty) * HALF_H;
        const col = Math.floor((sx - x0) / COLOR_TEXEL_W);
        const row = Math.floor(sy - y0);
        if (col < 1 || row < 4 || col >= cols - 1 || row >= rows - 1) return -1;
        return row * cols + col;
    };
    const onGrass = (i) => i >= 0 && surfaces[i] === S_GRASS && aoBuf[i] < 110;
    const list = [];
    const cluster = (key, salt, count, radius, fn) => {
        const comma = key.indexOf(',');
        const tileX = Number(key.slice(0, comma));
        const tileY = Number(key.slice(comma + 1));
        const cx = tileX + (hash2(tileX, tileY, salt) - 0.5) * 0.5;
        const cy = tileY + (hash2(tileX, tileY, salt + 1) - 0.5) * 0.5;
        for (let n = 0; n < count; n++) {
            const a = hash2(tileX, tileY, salt + 10 + n) * Math.PI * 2;
            const d = Math.sqrt(hash2(tileX, tileY, salt + 40 + n)) * radius;
            const tx = cx + Math.cos(a) * d;
            const ty = cy + Math.sin(a) * d;
            const i = texelAt(tx, ty);
            if (i < 0) continue;
            list.push({ i, row: Math.floor(i / cols), draw: fn, pick: hash2(tileX, tileY, salt + 70 + n), group: hash2(tileX, tileY, salt + 99), key });
        }
    };

    // Meadow pockets: flower tiles and the flower feature bed become one
    // cluster of a single bloom colour each (redundant 50% cull dropped).
    const blooms = BLOOMS[season] || BLOOMS.summer;
    const flowerKeys = new Set([...(r.flowerTiles?.keys?.() || [])]);
    for (const [key, feature] of r.featureTiles || []) if (feature === 'flowers') flowerKeys.add(key);
    if (blooms.length) {
        const flower = (d) => {
            if (!onGrass(d.i)) return;
            const col = d.i % cols;
            const color = blooms[Math.floor(d.group * blooms.length)];
            const root = turfOf(d.i).grass[0];
            put(col, d.row, root);
            put(col, d.row - 1, color);
            if (d.pick > 0.35) {
                put(col + 1, d.row, root);
                put(col + 1, d.row - 1, color);
            }
            if (d.pick > 0.65) put(col, d.row - 2, color);
        };
        for (const key of flowerKeys) {
            cluster(key, 100, 8, 0.36, flower);
        }
    }

    // Grass tufts on the scenery's tuft tiles: the small mown stamps.
    const tuft = (d) => {
        if (!onGrass(d.i)) return;
        const col = d.i % cols;
        const k = ctx.stepBuf[d.i] & STOP_MASK;
        const sx = x0 + col + 0.5;
        const sy = y0 + d.row + 0.5;
        const R = grassRampAt(ctx.drift, sx / TILE_WIDTH + sy / TILE_HEIGHT, sy / TILE_HEIGHT - sx / TILE_WIDTH, turfOf(d.i));
        stampTuft(ctx, d.pick < 0.5 ? TUFTS.T5a : TUFTS.T6a, col - 2, d.row, R, k, d.pick > 0.7);
    };
    for (const key of r.grassTuftTiles?.keys?.() || []) {
        cluster(key, 200, 3, 0.32, tuft);
    }

    // Low shrubs (bramble, fern, clover) replace the cube-based bush
    // sprites, drawn on grass only; one standing by a flower bed carries
    // the bed's bloom.
    const shrub = (d) => {
        if (!onGrass(d.i)) return;
        const col = d.i % cols;
        const stamp = d.pick < 0.4 ? SHRUBS.bramble : d.pick < 0.75 ? SHRUBS.fern : SHRUBS.clover;
        const comma = d.key.indexOf(',');
        const tx = Number(d.key.slice(0, comma));
        const ty = Number(d.key.slice(comma + 1));
        const boosted = blooms.length && (flowerKeys.has(d.key) || flowerKeys.has(`${tx + 1},${ty}`) || flowerKeys.has(`${tx - 1},${ty}`)
            || flowerKeys.has(`${tx},${ty + 1}`) || flowerKeys.has(`${tx},${ty - 1}`));
        const bloom = boosted ? blooms[Math.floor(d.group * blooms.length)] : FOLIAGE[3];
        const contact = turfOf(d.i).grass[0];
        // W2.4 — a bramble flowers ivory while the spring blossom is out.
        const ivory = hedgeBlossom && stamp === SHRUBS.bramble;
        const H = stamp.length;
        const W = stamp[0].length;
        const left = col - (W >> 1);
        const top = d.row + 1 - H + 1;
        for (let y = 0; y < H; y++) {
            for (let x = 0; x < W; x++) {
                const ch = stamp[y][x];
                if (ch === '.') continue;
                const cc = left + x;
                const rr = top + y;
                if (cc < 0 || rr < 0 || cc >= cols || rr >= rows || surfaces[rr * cols + cc] === 255) continue;
                let c = ch === 's' ? contact : ch === 'f' ? bloom : FOLIAGE[ch.charCodeAt(0) - 48];
                if (ivory && (ch === '4' || ch === '3')) {
                    const h = hash2(cc, rr, 2311);
                    if (ch === '4' && h < HEDGE_IVORY_LIT) c = BLOSSOM_IVORY[3];
                    else if (ch === '3' && h < HEDGE_IVORY_MID) c = BLOSSOM_IVORY[2];
                }
                put(cc, rr, c);
            }
        }
    };
    for (const key of r.bushTiles?.keys?.() || []) {
        cluster(key, 300, 1, 0.12, shrub);
    }

    // Bank reeds: vertical stalks on the dry side of the waterline.
    const reed = (d) => {
        const sd = sdBuf[d.i] / SD_SCALE;
        if (!(sd > -0.55 && sd < -0.24) || surfaces[d.i] === 255) return;
        const col = d.i % cols;
        const height = 3 + Math.floor(d.pick * 3);
        if (season === 'autumn') {
            // W2.4 — autumn reeds: willow-gold stalks, a 2-px cattail head.
            put(col, d.row, REED_AUTUMN.base);
            for (let k = 1; k < height; k++) put(col, d.row - k, k === height - 1 ? REED_AUTUMN.tip : REED_AUTUMN.mid);
            if (d.pick > 0.6) {
                put(col, d.row - height, REED_AUTUMN.head);
                put(col, d.row - height - 1, REED_AUTUMN.head);
            }
            return;
        }
        put(col, d.row, FOLIAGE[1]);
        for (let k = 1; k < height; k++) put(col, d.row - k, k === height - 1 ? FOLIAGE[3] : FOLIAGE[2]);
        if (d.pick > 0.6 && season !== 'winter') put(col, d.row - height, OCHRE[0]);
    };
    // Pebbles and field stones: lit top, shadow below.
    const pebble = (d) => {
        const s = surfaces[d.i];
        if (s === 255 || s === S_PLAZA || s === S_FLAG) return;
        const col = d.i % cols;
        put(col, d.row, ROAD[1]);
        put(col, d.row - 1, ROAD[d.pick > 0.5 ? 4 : 3]);
        if (d.pick > 0.7) put(col + 1, d.row, ROAD[2]);
    };
    const mushroom = (d) => {
        if (!onGrass(d.i)) return;
        const col = d.i % cols;
        put(col, d.row, SAND[4]);
        put(col, d.row - 1, d.pick > 0.5 ? hexRgb('#a4563a') : SAND[3]);
    };
    for (const [key, feature] of r.featureTiles || []) {
        if (feature === 'reeds') cluster(key, 400, 6, 0.45, reed);
        else if (feature === 'stones') cluster(key, 500, 4, 0.28, pebble);
        else if (feature === 'mushrooms') cluster(key, 600, 3, 0.22, mushroom);
    }

    yield;
    // Road-shoulder pebbles: only where a low-frequency mask allows, so they
    // gather in a few stretches rather than peppering every verge.
    for (let row = 4; row < rows - 1; row += 3) {
        if (due()) yield;
        const span = diamondSpan(row, cols);
        const cEnd = Math.min(cols - 2, span[1]);
        for (let col = Math.max(1, span[0]); col <= cEnd; col++) {
            const i = row * cols + col;
            if (surfaces[i] !== S_DIRT) continue;
            if (surfaces[i + 1] !== S_GRASS && surfaces[i - 1] !== S_GRASS) continue;
            const h = hash2(col, row, 77);
            if (h > 0.03) continue;
            const sx = x0 + col;
            const sy = y0 + row;
            if (vnoise(sx / 180, sy / 90, 78) < 0.55) continue;
            list.push({ i, row, draw: pebble, pick: h * 32, group: 0 });
        }
    }

    // Back-shore shingle/pebble pockets along NW/NE beaches: C1 stone[1..4]
    // clusters gathered in low-frequency coastal pockets, never an even pepper.
    for (let row = 4; row < rows - 1; row += 2) {
        if (due()) yield;
        const span = diamondSpan(row, cols);
        const cEnd = Math.min(cols - 2, span[1]);
        for (let col = Math.max(1, span[0]); col <= cEnd; col++) {
            const i = row * cols + col;
            if (surfaces[i] !== S_SAND || aoBuf[i] > 50) continue;
            const sx = x0 + col;
            const sy = y0 + row;
            const tx = sx / TILE_WIDTH + sy / TILE_HEIGHT;
            const ty = sy / TILE_HEIGHT - sx / TILE_WIDTH;
            if (tx > 2.2 && ty > 2.2) continue;
            const sd = sdBuf[i] / SD_SCALE;
            if (!(sd > -0.48 && sd < -0.04)) continue;
            const h = hash2(col, row, 813);
            if (h > 0.2) continue;
            const pocket = vnoise(sx / 84, sy / 42, 811);
            if (pocket < 0.44) continue;
            if (h > (pocket - 0.44) * 0.17) continue;
            list.push({
                i,
                row,
                pick: h * 32,
                group: hash2(col, row, 817),
                draw: (d) => {
                    if (surfaces[d.i] !== S_SAND) return;
                    const c = d.i % cols;
                    const topTone = d.group > 0.66 ? STONE[4] : d.group > 0.26 ? STONE[3] : STONE[2];
                    put(c, d.row - 1, topTone);
                    if (d.pick > 0.30) put(c + 1, d.row - 1, STONE[2]);
                    if (d.pick > 0.62) put(c + 1, d.row, STONE[1]);
                },
            });
        }
    }

    // Painter order: tall decals further down the screen draw last.
    list.sort((a, b) => a.row - b.row);
    yield;
    for (let k = 0; k < list.length; k++) {
        if ((k & 15) === 15 && due()) yield;
        list[k].draw(list[k]);
    }
}

// 2.6.3 — Poisson-disc tufts by mowing zone: one candidate per 2r × r cell
// (a ground-plane disc of radius r px), jittered inside the cell's middle.
// Mown within six rows of a path or in contact shade, meadow beyond, the
// forest floor its own sparse lush set.
const TUFT_ZONES = Object.freeze([
    Object.freeze({ zone: 0, cw: 18, ch: 9, stamps: [TUFTS.T5a, TUFTS.T6a], p: 0.75, salt: 2101 }),
    Object.freeze({ zone: 1, cw: 12, ch: 6, stamps: [TUFTS.T7a, TUFTS.T7b, TUFTS.T8a, TUFTS.T9a], p: 0.62, salt: 2111 }),
    Object.freeze({ zone: 2, cw: 22, ch: 11, stamps: [TUFTS.T5a], p: 0.7, salt: 2121 }),
]);
const MOWN_ROWS = 6 * CHAMFER_A_Y;

export function* drawTufts(r, ctx) {
    const { cols, rows, x0, y0, surfaces, aoBuf, stepBuf, edge, drift, due } = ctx;
    const turf = ctx.turf || groundTurfFor(ctx.season);
    // W2.4 — the dew's candidate texels: the tips and lit crescents of the
    // tufts that stand in the sun (no contact shade, outside every crown).
    const sites = ctx.dewSites || null;
    const crowns = ctx.crowns || null;
    for (const Z of TUFT_ZONES) {
        for (let cy = 0; cy * Z.ch < rows; cy++) {
            if (due()) yield;
            for (let cx = 0; cx * Z.cw < cols; cx++) {
                if (hash2(cx, cy, Z.salt) >= Z.p) continue;
                const col = cx * Z.cw + Math.floor((0.2 + 0.6 * hash2(cx, cy, Z.salt + 1)) * Z.cw);
                const row = cy * Z.ch + Math.floor((0.2 + 0.6 * hash2(cx, cy, Z.salt + 2)) * Z.ch);
                if (row < 6 || row >= rows - 1 || col < 1 || col >= cols - 10) continue;
                const i = row * cols + col;
                if (surfaces[i] !== S_GRASS) continue;
                const sx = x0 + col + 0.5;
                const sy = y0 + row + 0.5;
                const tx = sx / TILE_WIDTH + sy / TILE_HEIGHT;
                const ty = sy / TILE_HEIGHT - sx / TILE_WIDTH;
                const forest = bilin(drift.forest, tx, ty) > FOREST_ZONE;
                const zone = forest ? 2 : edge[i] < MOWN_ROWS || aoBuf[i] > 0 ? 0 : 1;
                if (zone !== Z.zone) continue;
                const pick = hash2(cx, cy, Z.salt + 3);
                const stamp = Z.stamps[Math.floor(pick * Z.stamps.length)];
                const T = turfAt(turf, tx, ty, col, row);
                const R = forest ? T.lush : grassRampAt(drift, tx, ty, T);
                const sunlit = sites && !forest && aoBuf[i] === 0 && !(crowns && crowns.dist[i] / CROWN_DIST_SCALE < CROWN_REACH);
                stampTuft(ctx, stamp, col, row, R, stepBuf[i] & STOP_MASK, hash2(cx, cy, Z.salt + 4) < 0.3, false, sunlit ? sites : null);
            }
        }
    }
}

// 2.7 — OA-T3 transitions along the first ring of turf (chamfer 5–19, the
// texels within two rows of a path): the kerb's grass-owned crease and its
// blades, blades over the path above, a crease with pebbles over the path
// below, dune tufts and the wrack line on the beach, and the earth bank's
// grass lip over an E0 face.
export function* drawTransitions(r, ctx) {
    const { cols, rows, x0, y0, surfaces, stepBuf, sdBuf, edge, put, season, due, drift, bankZone } = ctx;
    const turf = ctx.turf || groundTurfFor(season);
    const breaks = creaseBreaks();
    const anchors = bladeAnchors();
    const dunes = duneAnchors();
    const pebbles = pebbleRuns();
    const wrack = wrackDashes();
    // The kerb crease breaks on the season's turf (§2.4: winter on
    // `grassDormant[2]` / `[3]`).
    const N = MAP_SIZE;
    const WRACK_LO = -0.1 * SD_SCALE;
    const WRACK_HI = -0.05 * SD_SCALE;
    const kerb = (j) => (stepBuf[j] & KERB_MASK) !== 0;
    const pathRamp = (s) => (s === S_CINDER ? CINDER : s === S_GRAVEL || s === S_ROAD ? ROAD : s === S_PLAZA ? PLAZA : s === S_FLAG ? PLAZA_COOL : DIRT);
    for (let row = 6; row < rows - 3; row++) {
        if (due()) yield;
        const sy = y0 + row + 0.5;
        const span = diamondSpan(row, cols);
        const cEnd = Math.min(cols - 11, span[1]);
        for (let col = Math.max(2, span[0]); col <= cEnd; col++) {
            const i = row * cols + col;
            const s = surfaces[i];
            if (s === S_SAND) {
                // The wrack line: dashes of drift timber and weed along the
                // top row of the strand (sd −0.10 … −0.05), in patches.
                const tone = wrack[col];
                if (!tone) continue;
                const q = sdBuf[i];
                if (q < WRACK_LO || q > WRACK_HI) continue;
                const above = sdBuf[i - cols];
                if (above >= WRACK_LO && above <= WRACK_HI) continue;
                if (hash2(col >> 4, row >> 3, 1655) < 0.35) continue;
                put(col, row, tone === 1 ? TIMBER[1] : DIRT[0]);
                continue;
            }
            if (s !== S_GRASS) continue;
            const T = turfAtTexel(turf, x0, y0, col, row);
            if (bankZone && surfaces[i + cols] === 255 && sdBuf[i + cols] > 0) {
                // E0 — the earth bank's grass lip: the last land row above
                // the face is its row −1.
                const sx = x0 + col + 0.5;
                const ty = Math.max(0, Math.min(N - 1, Math.round(sy / TILE_HEIGHT - sx / TILE_WIDTH)));
                const tx = Math.max(0, Math.min(N - 1, Math.round(sx / TILE_WIDTH + sy / TILE_HEIGHT)));
                if (bankZone[ty * N + tx] === 1) put(col, row, T.grass[4]);
            }
            const up = surfaces[i - cols];
            if (up === S_SAND) {
                // Dune tufts at the turf's edge, over the strand (the strand
                // is not a chamfer source, so this edge is found here).
                if (dunes[col] & 1 && hash2(col, row, 2211) < 0.35) {
                    stampTuft(ctx, hash2(col, row, 2213) < 0.5 ? TUFTS.T5a : TUFTS.T6a,
                        col, row, T.dry, Math.min(3, stepBuf[i] & STOP_MASK), hash2(col, row, 2215) < 0.3, true);
                }
                continue;
            }
            const e = edge[i];
            if (e < CHAMFER_A_X || e >= 2 * CHAMFER_A_Y) continue;
            const kerbUp = kerb(i - cols);
            if (kerbUp || kerb(i - 1) || kerb(i + 1) || kerb(i + cols)) {
                // The kerb's crease, broken every 5–9 px by a blade over it.
                if (breaks[col] & 1) {
                    put(col, row, T.grass[2]);
                    if (kerbUp) put(col, row - 1, T.grass[3]);
                } else {
                    put(col, row, T.grass[0]);
                }
            }
            if (isPath(up) && anchors[col] & 1 && hash2(col, row, 2201) < (kerbUp ? 0.27 : 0.55)) {
                // Blades over the path above: small where the verge is mown
                // (and always over a kerb), mid in unmown stretches, large
                // where deep turf stands behind.
                const sx = x0 + col + 0.5;
                const verge = vnoise(sx / 60, sy / 30, 1206);
                const deep = edge[i + 2 * cols] >= 2 * CHAMFER_A_Y;
                const set = kerbUp || verge < 0.55 ? BLADES_SMALL : deep && hash2(col, row, 2203) < 0.5 ? BLADES_LARGE : BLADES_MID;
                const heights = set[Math.floor(hash2(col, row, 2205) * set.length)];
                const R = grassRampAt(drift, sx / TILE_WIDTH + sy / TILE_HEIGHT, sy / TILE_HEIGHT - sx / TILE_WIDTH, T);
                for (let x = 0; x < heights.length; x++) {
                    const hgt = heights[x];
                    for (let k = 1; k <= hgt; k++) {
                        if (!isPath(surfaces[i + x - k * cols])) break;
                        put(col + x, row - k, hgt === 1 ? R[3] : k === hgt ? R[4] : k === 1 ? R[2] : R[3]);
                    }
                }
            }
            const down = surfaces[i + cols];
            if (isPath(down) && !kerb(i + cols)) {
                // The path below the turf: a 1 px crease, a pebble every
                // 9–15 px.
                put(col, row + 1, pathRamp(down)[0]);
                if (pebbles[col] & 1 && hash2(col, row, 2221) < 0.6) {
                    put(col, row + 1, ROAD[1]);
                    put(col, row, ROAD[3]);
                }
            }
        }
    }
}
