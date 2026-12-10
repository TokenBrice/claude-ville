#!/usr/bin/env node
// Wave 5-B (Spec 03 §1.2 item 5.4, Spec 04 §5.3, D6) — Harbor lifted-roof
// cutaway baker: the Chart Loft.
//
// Writes four 384 x 284 layers beside `building.harbor/base.png` (anchor
// [131, 154]), pixel-registered with the base and confined to the oriel's
// upper storey: a parallelogram sheared on the oriel wall's own slope (-0.5)
// that holds the whole slate hood (`x 133..167`, wall rows 90..122,
// `BUILDING_VISUAL_REGISTRY.harbor.aperture`):
//
//   roof.png        base.png's own slate hood, bay window and timbering over
//                   the cut, byte-exact (lifted on a 4 x 4 Bayer order).
//   aperture.png    the counting-house wall (plaster between oak studs and a
//                   brace, a small leaded window and the signal-rack bracket)
//                   over a planked loft floor, every course on the slope.
//   interior.png    the drafting chart table's trestles, the ledger desk's
//                   legs and a bin of rolled charts, drawn after the
//                   occupants (the live table and desk tops sit on them).
//   foreground.png  the near corner posts, the hood's tie beam and the sill
//                   plate.
//
// The loft adds no text: the signal rack's lanterns and their overflow
// numeral are drawn live by `drawHarborCutaway` (pixel stamps only).
//
// Usage:
//   node scripts/sprites/bake-cutaway-harbor.mjs           # write the 4 layers
//   node scripts/sprites/bake-cutaway-harbor.mjs --check   # verify on-disk bytes + invariants
//   node scripts/sprites/bake-cutaway-harbor.mjs --help

import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { normalizeApertureLayers } from '../../claudeville/src/presentation/character-mode/BuildingApertureModel.js';
import { HARBOR_CUTAWAY_PROFILE } from '../../claudeville/src/presentation/character-mode/BuildingCutaways.js';
import { getBuildingApertureProfile } from '../../claudeville/src/presentation/character-mode/BuildingVisualRegistry.js';
import {
    BUILDINGS_DIR,
    CUTAWAY_SOURCES_DIR,
    OUTLINE_INK as INK,
    PixelLayer,
    R,
    compositeCutawaySource,
    cropRoof,
    cutColumn,
    cutawayMask,
    inspectAuthoredLayer,
    inspectRoofLayer,
    inspectSlots,
    maskBounds,
    readPng,
    runCutawayBakerCli,
} from './bake-cutaway-command.mjs';

export const HARBOR_DIR = join(BUILDINGS_DIR, 'building.harbor');
export const HARBOR_APERTURE_SOURCE = join(CUTAWAY_SOURCES_DIR, 'cutaway-harbor-aperture.png');
export const HARBOR_INTERIOR_SOURCE = join(CUTAWAY_SOURCES_DIR, 'cutaway-harbor-interior.png');
// Oak studs of the counting-house wall (sprite x; vertical on the sheared wall).
export const HARBOR_STUDS = Object.freeze([139, 150, 161]);

// W5 Fix-B (Fable P1-1) — the loft is sheared on the oriel's wall slope:
// a texel's wall row is `y - slope * (x - x0)` (constant along the wall).
const CUT = HARBOR_CUTAWAY_PROFILE.cut;
export const wallRow = (x, y) => y - CUT.slope * (x - CUT.x0);
export const rowY = (x, row) => Math.round(row + CUT.slope * (x - CUT.x0));
export const HARBOR_ROWS = Object.freeze({
    plate: CUT.top + 1,
    floor: HARBOR_CUTAWAY_PROFILE.floor.at[1],
    sill: CUT.bottom - 2,
});

function paintHarborAperture(layer) {
    compositeCutawaySource(layer, HARBOR_APERTURE_SOURCE);
    // Signal-rack bracket on the wall (the live beam hangs from it).
    const rack = HARBOR_CUTAWAY_PROFILE.signalRack.at;
    layer.set(rack[0] - 1, rack[1] - 2, INK);
    layer.set(rack[0] - 1, rack[1] - 1, R.timber[0]);
    layer.set(rack[0] - 2, rack[1], R.timber[0]);
}

function paintHarborInterior(layer) {
    compositeCutawaySource(layer, HARBOR_INTERIOR_SOURCE);
}

function paintHarborForeground(layer, aperture, mask, base) {
    const { width, height } = base;
    const { minX, maxX } = maskBounds(mask, width, height);
    for (let x = minX; x <= maxX; x++) {
        const col = cutColumn(mask, width, height, x);
        if (!col) continue;
        // The hood's tie beam overhead.
        layer.set(x, col.top, INK);
        layer.set(x, col.top + 1, R.timber[1]);
        // The sill plate the loft floor rests on.
        layer.set(x, col.bottom - 2, R.timber[3]);
        layer.set(x, col.bottom - 1, R.timber[1]);
        layer.set(x, col.bottom, INK);
    }
    // Near corner posts.
    for (const [x, color] of [[minX, INK], [minX + 1, R.timber[1]], [minX + 2, R.timber[2]], [maxX - 1, R.timber[1]], [maxX, INK]]) {
        const col = cutColumn(mask, width, height, x);
        if (!col) continue;
        for (let y = col.top; y <= col.bottom; y++) layer.set(x, y, color);
    }
}

export function bakeHarborCutaway({ base = readPng(join(HARBOR_DIR, 'base.png')) } = {}) {
    const aperture = getBuildingApertureProfile('harbor');
    if (!aperture) return { errors: ['registry: harbor has no aperture profile'], layers: {} };
    const errors = [];
    const notes = [];
    const stack = normalizeApertureLayers(aperture.layers);
    if (!stack?.hasRoof) errors.push('registry: harbor aperture must be a 4-layer lifted-roof cutaway');
    const mask = cutawayMask(aperture.cut, base);

    const roof = cropRoof(base, mask);
    const ap = new PixelLayer(base.width, base.height, mask);
    paintHarborAperture(ap, aperture, mask, base);
    const interior = new PixelLayer(base.width, base.height, mask);
    paintHarborInterior(interior);
    const foreground = new PixelLayer(base.width, base.height, mask);
    paintHarborForeground(foreground, aperture, mask, base);

    let uncovered = 0;
    for (let i = 0; i < mask.length; i++) if (mask[i] && ap.data[i * 4 + 3] === 0) uncovered++;
    if (uncovered) errors.push(`aperture: ${uncovered} cut texel(s) left uncovered`);
    const dims = { width: base.width, height: base.height, mask };
    errors.push(...inspectRoofLayer(roof, base, mask));
    errors.push(...inspectAuthoredLayer('aperture', ap, dims));
    errors.push(...inspectAuthoredLayer('interior', interior, dims));
    errors.push(...inspectAuthoredLayer('foreground', foreground, dims));
    errors.push(...inspectSlots(aperture, ap, aperture.slots));
    notes.push(`cut texels ${mask.reduce((sum, v) => sum + v, 0)} (sheared ${CUT.slope}), 2 slots, signal rack at [${HARBOR_CUTAWAY_PROFILE.signalRack.at}]`);
    return {
        errors,
        notes,
        mask,
        layers: {
            [stack?.roof || 'roof']: roof,
            [stack?.aperture || 'aperture']: ap,
            [stack?.interior || 'interior']: interior,
            [stack?.foreground || 'foreground']: foreground,
        },
    };
}

const USAGE = [
    'Usage: node scripts/sprites/bake-cutaway-harbor.mjs [--check] [--out=<dir>] [--help]',
    '',
    'Bakes building.harbor/{roof,aperture,interior,foreground}.png (384x284, anchor [131,154]):',
    'the Spec 04 §5.3 Chart Loft lifted-roof cutaway. 0 PixelLab generations.',
    '',
    '  --check      Verify the on-disk layers match the deterministic bake and its invariants.',
    '  --out=<dir>  Write (or check) the layers in <dir> instead of the sprite folder.',
].join('\n');

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
    process.exit(runCutawayBakerCli({ label: 'cutaway:harbor', dir: HARBOR_DIR, bake: bakeHarborCutaway, usage: USAGE }));
}
