// Snow and frost re-tone a copy of the base ground while preserving its lattice and material ranks.

import { MAP_SIZE, TILE_WIDTH, TILE_HEIGHT } from '../../config/constants.js';
import { frostQuarterOf, frostRisingOf, snowBucketOf } from './GroundState.js';
import { frostHolds, frostShadeField, frostShadeKey } from './FrostMelt.js';
import { lookStrength } from './LookStrengths.js';
import {
    FIELD_TEXEL_W, GROUND_SLICE_MS, diamondSpan, KERB_MASK, FOOTING_FLAG, WORN_FLAG, S_GRASS, S_SAND, S_DIRT,
    S_ROAD, S_PLAZA, S_CINDER, S_EARTH, mixRgb, ramp, GRASS, SURFACES, BAYER, hash2, fbm, buildOccluders,
    occlusionAt, CROWN_DIST_SCALE, crownFieldSlices,
} from './GroundInputs.js';

// ---- 5.2 winter ground -----------------------------------------------------

// Snow lies only after the village's own winter precipitation (C-W2
// `snowCover`, M9): the base bake is re-toned per quarter of snow cover (≤ 4
// bakes over a day's snowfall). World-anchored fbm + a 2×2 Bayer decide where
// snow lies; each snowy texel takes the `snow` ramp stop of its own luminance
// rank, so the ground's texture reads through the snow. Grass and sand take
// full courses; trodden earth turns to slush (grey snow over the dark ruts);
// paving is swept (whole drifts only where the snow lies deepest, elsewhere a
// dark seam in the deepest joints; W2.4: on an avenue's worn crown the drift
// is packed two stops down and half trodden to slush over the stone, and the
// kerbs hold the swept snow a stop up); cover thins under tree crowns and
// at the eaves (contact AO). Bake-owned footing faces (E1) are vertical
// stone and take none. Doors, banners and status marks are sprites and
// overlays drawn over the terrain, so snow never covers them. A clear night
// from November to February rimes the lawns white instead (`frost`, BI-5):
// the whole rime at quarter 4, and at 3–1 only what FrostMelt keeps (the
// shade of the raking casts and walls, and the open lawn far from the sun).
const SNOW = ramp('snow');
const lumaOf = (c) => c[0] * 0.2126 + c[1] * 0.7152 + c[2] * 0.0722;
const SNOW_RANK_LUMAS = SURFACES.map(s => s.ramp.map(lumaOf));
// W2.4 (R10) — the grass ranks follow the bake's turf (dormant in winter);
// the shared value ladder keeps every season's stops on their own rank.
export function snowRankLumas(turf = null) {
    if (!turf || turf.primary.grass === GRASS) return SNOW_RANK_LUMAS;
    const lumas = SNOW_RANK_LUMAS.slice();
    lumas[S_GRASS] = turf.primary.grass.map(lumaOf);
    return lumas;
}
// W2.4 (spec 02 §4.13) — trampled avenue crowns: on the worn centre band a
// lying snow packs down SNOW_TRAMPLE_STEPS stops, and TRAMPLE_BARE_SHARE of
// those texels (a fixed hash) show the bare stone mixed half with `snow[0]`
// (slush); kerb texels hold the snow swept off the crown one stop up.
const SNOW_TRAMPLE_STEPS = 2;
const TRAMPLE_BARE_SHARE = 0.5;
const SNOW_KERB_PILE = 1;
const SNOW_GRASS = new Set([S_GRASS, S_SAND]);
const SNOW_SLUSH = new Set([S_DIRT, S_CINDER, S_EARTH]);
// Five ground ranks map onto four snow stops ([1, 2, 3, 3, 4]) so hollows and
// contact AO read in cool snow shade while live SD-1 ShadeField owns cast shade.
const SNOW_TONE_BY_RANK = Object.freeze([1, 2, 3, 3, 4]);
// BI-5 — the share of the lit grass texels a frost rimes.
const FROST_DENSITY = 0.8;
// GW-3 (look `gw3`) — frost in patches: a texel rimes where a low-frequency
// world-locked field (FROST_PATCH_SCALE 2-px columns across, 2:1 on the
// ground) (the hollows and open ground where cold air pools) pushed up under
// shelter (no rime forms under eaves or crowns) stays under FROST_PATCH_ON.
// The strength s scales the per-texel grain (FROST_PATCH_GRAIN at 1, ragged
// at 0.5) and fills the dark creases (share s of them rime inside a patch,
// all at 1). The tone rides the frost quarter: the night's whole rime
// (quarter 4) is calm, one snow stop with a lit stop only on the brightest
// blades and a dithered rim; the melting dawn quarters are crisp, two stops
// and a hard dark wet edge where the rime has gone.
const FROST_PATCH_SCALE = 12;
const FROST_PATCH_ON = 0.5;
const FROST_PATCH_GRAIN = 0.05;
const FROST_PATCH_SHELTER = 0.5;
const FROST_PATCH_RIM = 0.035;
// EY-5 — the rising rime's patch threshold per quarter (1–3; 4 is
// FROST_PATCH_ON): each quarter's patches hold the last's, growing out from
// the coldest open ground.
const FROST_RISE_ON = Object.freeze([0, 0.32, 0.39, 0.45]);

// Whether a texel at world-px column `wx` (from x0) rimes at patch strength
// `s` (> 0) under threshold `on`; 2 = the rim course, 1 = inside, 0 = none.
// The shelter is read from the weather field's 2×1 cell.
function frostPatchAt(col, wx, row, rank, s, weather, on = FROST_PATCH_ON) {
    const o = (row * weather.cols + (wx >> 1)) * 4;
    const shelter = weather.data[o + 1] / 255;
    const field = fbm(wx / (FROST_PATCH_SCALE * 2), row / (FROST_PATCH_SCALE / 2), 1409)
        + (hash2(col, row, 1409) - 0.5) * (FROST_PATCH_GRAIN + (1 - s) * 0.5)
        + FROST_PATCH_SHELTER * shelter;
    if (field >= on) return 0;
    if (rank < 2 && hash2(col, row, 1411) >= s) return 0;
    return on - field < FROST_PATCH_RIM ? 2 : 1;
}

// EY-3 — the eave cover over the texel centred at world (sx, sy): the
// contact AO's occluders, each weighted by its shelter share.
function shelterAt(occluders, sx, sy) {
    const tx = sx / TILE_WIDTH + sy / TILE_HEIGHT;
    const ty = sy / TILE_HEIGHT - sx / TILE_WIDTH;
    const N = MAP_SIZE;
    const clampI = (v) => (v < 0 ? 0 : v >= N ? N - 1 : v);
    const bucket = occluders[clampI(Math.round(ty)) * N + clampI(Math.round(tx))];
    return bucket ? occlusionAt(bucket, tx, ty, true) : 0;
}

function rankOf(luma, lumas) {
    let best = 0;
    let bestD = Infinity;
    for (let k = 0; k < lumas.length; k++) {
        const d = Math.abs(lumas[k] - luma);
        if (d < bestD) { bestD = d; best = k; }
    }
    return best;
}

// `rising` (EY-5): a frost quarter of the night's rising rime (1–3), which
// grows on the patch field in the calm night tone instead of melting.
export function bakeWinterGround(r, base, snowBucket, frost, frostPatches = 0, rising = false) {
    const bands = winterGroundBands(r, base, snowBucket, frost, frostPatches, rising);
    let step = bands.next();
    while (!step.done) step = bands.next();
    return step.value;
}

// Rows of the winter bake per idle slice when a stage is prepared off the
// frame (`prepare` in GroundBake).
const WINTER_BAND_ROWS = 64;

// The world-anchored fbm of one row, sampled every NOISE_STEP px and read
// linearly between (the fields vary over 26–30 px).
const NOISE_STEP = 4;
function rowNoise(out, row, sxScale, rowScale, salt) {
    for (let k = 0; k < out.length; k++) out[k] = fbm(k * NOISE_STEP / sxScale, row / rowScale, salt);
    return (wx) => {
        const g = wx / NOISE_STEP;
        const k = g | 0;
        const f = g - k;
        return out[k] + (out[k + 1] - out[k]) * f;
    };
}

// The winter bake in bands of WINTER_BAND_ROWS rows: yields between bands,
// returns the canvas. Re-tones the 1×1 colour lattice texel by texel.
export function* winterGroundBands(r, base, snowBucket, frost, frostPatches = 0, rising = false) {
    const { rows, x0, y0, weather } = base;
    const grid = base.color || { cols: base.cols, texelW: base.texelW || FIELD_TEXEL_W, surfaces: base.surfaces, aoBuf: base.aoBuf, stepBuf: null };
    const { cols, texelW, surfaces, aoBuf, stepBuf } = grid;
    const patches = weather ? frostPatches : 0;
    // W2.4 — the base's turf: its grass ranks and the rime's wet edge.
    const rankLumas = snowRankLumas(grid.turf || null);
    const turfRoot = (grid.turf?.primary.grass || GRASS)[0];
    const w = cols * texelW;
    const image = base.canvas.getContext('2d').getImageData(0, 0, w, rows);
    yield;
    const D = image.data;
    const cover = Math.max(0, Math.min(4, snowBucket)) / 4;
    let sliceStart = performance.now();
    const due = () => performance.now() - sliceStart >= GROUND_SLICE_MS;
    let crowns = null;
    if (cover > 0) {
        const crownGen = crownFieldSlices(r, { cols, rows, x0, y0, texelW, due });
        let step = crownGen.next();
        while (!step.done) {
            yield;
            sliceStart = performance.now();
            step = crownGen.next();
        }
        crowns = step.value;
        yield;
    }
    // EY-3 — the eaves thin the snow by each occluder's shelter share, read
    // only where the contact AO is non-zero.
    let occluders = null;
    if (cover > 0) {
        occluders = buildOccluders(r);
        yield;
    }
    const rime = frostQuarterOf({ frost });
    const rise = rising && rime > 0 && rime < 4;
    const night = rime >= 4 || rise;
    let shade = null;
    if (rime > 0 && rime < 4 && !rise) {
        shade = frostShadeField(r, { cols, rows, x0, y0, texelW, aoBuf });
        yield;
    }
    const write = texelW === 1
        ? (o, c) => { D[o] = c[0]; D[o + 1] = c[1]; D[o + 2] = c[2]; }
        : (o, c) => { D[o] = c[0]; D[o + 1] = c[1]; D[o + 2] = c[2]; D[o + 4] = c[0]; D[o + 5] = c[1]; D[o + 6] = c[2]; };
    const span = new Float32Array(Math.ceil(w / NOISE_STEP) + 2);
    const meltSpan = new Float32Array(span.length);
    for (let row = 0; row < rows; row++) {
        if (row > 0 && row % WINTER_BAND_ROWS === 0) yield;
        const snowNoise = rowNoise(span, row, 30, 15, 1401);
        const meltNoise = rime ? rowNoise(meltSpan, row, 26, 13, 1413) : null;
        const lattice = diamondSpan(row, cols, texelW);
        const cEnd = lattice[1];
        for (let col = lattice[0]; col <= cEnd; col++) {
            const i = row * cols + col;
            const s = surfaces[i];
            if (s === 255) continue;
            if (stepBuf && stepBuf[i] & FOOTING_FLAG) continue;
            const o = (row * w + col * texelW) * 4;
            const rank = rankOf(lumaOf([D[o], D[o + 1], D[o + 2]]), rankLumas[s]);
            const sx = col * texelW;
            const noise = snowNoise(sx) + BAYER[(row & 1) * 2 + (col & 1)] * 0.1;
            let snowy = false;
            if (cover > 0) {
                const cd = crowns.dist[i] / CROWN_DIST_SCALE;
                const crownThin = cd < 1 ? 0.3 + 0.7 * cd : 1;
                const eave = aoBuf[i] ? shelterAt(occluders, x0 + sx + texelW / 2, y0 + row + 0.5) : 0;
                const eaveThin = 1 - Math.min(1, eave * 1.8) * 0.9;
                let local = cover * crownThin * eaveThin;
                if (s === S_SAND) local *= 0.6;
                const threshold = 0.1 + local * 0.88;
                if (SNOW_GRASS.has(s)) {
                    if (noise < threshold) {
                        snowy = true;
                        // A thin course one stop darker at each drift's rim.
                        const rim = threshold - noise < 0.05 ? 1 : 0;
                        write(o, SNOW[Math.max(0, SNOW_TONE_BY_RANK[rank] - rim)]);
                    }
                } else if (SNOW_SLUSH.has(s)) {
                    if (noise < threshold * 0.85) {
                        snowy = true;
                        // Slush: grey packed snow on the crowns of the ruts,
                        // the dark ruts themselves stay open.
                        if (rank >= 2) write(o, SNOW[rank >= 4 ? 1 : 0]);
                    }
                } else if (stepBuf && (s === S_ROAD || s === S_PLAZA) && stepBuf[i] & KERB_MASK && noise < threshold * 0.85) {
                    // W2.4 — the kerb: the snow swept off the avenue piles
                    // on it, one stop over the rank's own tone.
                    snowy = true;
                    write(o, SNOW[Math.min(SNOW.length - 1, SNOW_TONE_BY_RANK[rank] + SNOW_KERB_PILE)]);
                } else if (noise < threshold * 0.4) {
                    // Paving: a drift lies whole over the stones where the
                    // snow is deepest, one stop under a grass snowfield.
                    snowy = true;
                    if (stepBuf && stepBuf[i] & WORN_FLAG) {
                        // W2.4 — the trampled crown: packed snow two stops
                        // down, half of it trodden to slush over the stone.
                        if (hash2(col, row, 1417) < TRAMPLE_BARE_SHARE) write(o, mixRgb([D[o], D[o + 1], D[o + 2]], SNOW[0], 0.5));
                        else write(o, SNOW[Math.max(0, SNOW_TONE_BY_RANK[rank] - SNOW_TRAMPLE_STEPS)]);
                    } else {
                        write(o, SNOW[Math.max(0, SNOW_TONE_BY_RANK[rank] - 1)]);
                    }
                } else if (rank === 0 && noise < threshold * 0.8) {
                    // The swept rest keeps snow only in its deepest joints,
                    // in the darkest snow stop, so the joints read as a cool
                    // seam, not a light lattice over the stones.
                    snowy = true;
                    write(o, SNOW[0]);
                }
            }
            // BI-5 — the rime: most of the lit grass (ranks 2–4) a stop under
            // the snow, its dark creases left green so the lawn's texture
            // reads through; kept by quarter in shade and far from the sun.
            if (snowy || !rime || s !== S_GRASS) continue;
            if (patches > 0) {
                // GW-3 — frost in patches (see FROST_PATCH_ON).
                const patch = frostPatchAt(col, sx, row, rank, patches, weather, rise ? FROST_RISE_ON[rime] : FROST_PATCH_ON);
                if (!patch || !(night || frostHolds(rime, shade, col, row, meltNoise(sx)))) continue;
                if (night) {
                    if (patch === 2 && BAYER[(row & 1) * 2 + (col & 1)] > 0) continue;
                    write(o, SNOW[rank >= 4 ? 1 : 0]);
                } else {
                    write(o, patch === 2 ? turfRoot : SNOW[rank >= 3 ? 1 : 0]);
                }
                continue;
            }
            if (rank >= 2 && hash2(col, row, 1409) < FROST_DENSITY * (rise ? rime / 4 : 1)
                && (night || frostHolds(rime, shade, col, row, meltNoise(sx)))) {
                write(o, SNOW[rank >= 3 ? 1 : 0]);
            }
        }
    }
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = rows;
    canvas.getContext('2d').putImageData(image, 0, 0);
    return canvas;
}

export function winterKeyOf(renderer) {
    const ground = renderer._groundState;
    const bucket = snowBucketOf(ground?.snowCover);
    const frost = frostQuarterOf(ground);
    // GW-3: the patch strength keys only a frosty bake, and only when on, so
    // the look at 0 keeps today's key.
    const patches = frost ? frostPatchStrength() : 0;
    // EY-5: the night's rising rime ('r') bakes apart from the dawn melt.
    const rising = frostRisingOf(ground);
    // SD-1: a melting frost lies in the sundial's shade while that look is on
    // (FrostMelt `frostShadeKey`, '' with it off).
    return bucket || frost ? `w${bucket}f${frost}${rising ? 'r' : ''}${patches ? `p${patches}` : ''}${rising ? '' : frostShadeKey(frost)}` : '';
}

export function frostPatchStrength() {
    return lookStrength('gw3');
}
