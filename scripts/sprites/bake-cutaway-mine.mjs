#!/usr/bin/env node
// Mine lifted-roof Bayer cutaway baker: the Crystal Assay Drift.
//
// Writes four 256 x 232 layers beside `building.mine/base.png` (anchor
// [128, 203]), pixel-registered with the base and confined to the east granite
// flank (`x 126..184`, wall rows 126..170, slope -0.5,
// `BUILDING_VISUAL_REGISTRY.mine.aperture`):
//
//   roof.png        base.png's own faceted granite hillside over the cut,
//                   byte-exact (lifted on a 4 x 4 Bayer order).
//   aperture.png    timber-shored subterranean granite drift back wall with
//                   heavy oak pit-props, drift sconce, and tracked plank floor.
//   interior.png    left crystal ore-bin and right oak assay bench trestles
//                   (drawn over occupants' legs).
//   foreground.png  the overhead drift cap-beam, cut granite jambs, and stone
//                   floor sill.
//
// Zero text: crystal seam clusters, overflow numeral stamps, and assay bench
// ingots are painted live by `drawMineCutaway` using pure integer `fillRect`.
//
// Usage:
//   node scripts/sprites/bake-cutaway-mine.mjs           # write the 4 layers
//   node scripts/sprites/bake-cutaway-mine.mjs --check   # verify on-disk bytes + invariants
//   node scripts/sprites/bake-cutaway-mine.mjs --help

import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { normalizeApertureLayers } from '../../claudeville/src/presentation/character-mode/BuildingApertureModel.js';
import { MINE_CUTAWAY_PROFILE } from '../../claudeville/src/presentation/character-mode/BuildingCutaways.js';
import { getBuildingApertureProfile } from '../../claudeville/src/presentation/character-mode/BuildingVisualRegistry.js';
import {
    BUILDINGS_DIR,
    OUTLINE_INK as INK,
    PixelLayer,
    R,
    cropRoof,
    cutColumn,
    cutawayMask,
    hash2,
    inspectAuthoredLayer,
    inspectRoofLayer,
    inspectSlots,
    maskBounds,
    paintSconce,
    readPng,
    runCutawayBakerCli,
} from './bake-cutaway-command.mjs';

export const MINE_DIR = join(BUILDINGS_DIR, 'building.mine');
export const MINE_PROPS = Object.freeze([132, 168]);

const CUT = MINE_CUTAWAY_PROFILE.cut;
export const wallRow = (x, y) => y - CUT.slope * (x - CUT.x0);
export const rowY = (x, row) => Math.round(row + CUT.slope * (x - CUT.x0));
export const MINE_ROWS = Object.freeze({
    plate: CUT.top + 2,
    floor: MINE_CUTAWAY_PROFILE.floor.at[1],
    sill: CUT.bottom - 2,
});

function paintMineAperture(layer, aperture, mask, base) {
    const { width, height } = base;
    const { minX, maxX } = maskBounds(mask, width, height);
    const floorRow = MINE_ROWS.floor;
    for (let x = minX; x <= maxX; x++) {
        const col = cutColumn(mask, width, height, x);
        if (!col) continue;
        for (let y = col.top; y <= col.bottom; y++) {
            const r = wallRow(x, y);
            let color;
            if (r < MINE_ROWS.plate) color = R.timber[0];
            else if (r < MINE_ROWS.plate + 1.5) color = R.timber[1];
            else if (r < floorRow - 1) {
                // Dark cool subterranean granite strata with carved pick courses.
                const course = Math.floor((r - MINE_ROWS.plate) / 4);
                const seam = Math.floor(r - MINE_ROWS.plate) % 4 === 0;
                const block = Math.floor((x - minX + (course & 1) * 4) / 7);
                const joint = ((x - minX + (course & 1) * 4) % 7) === 0;
                const tone = hash2(block, course, 17) % 6;
                if (seam || joint) color = R.slate[0];
                else if (tone === 0) color = R.stone[2];
                else if (tone === 1) color = R.slate[2];
                else color = R.stone[1];
            } else if (r < floorRow) color = R.slate[0];
            else {
                // Timber-planked drift floor with twin narrow-gauge iron rails.
                const rel = Math.floor(r - floorRow);
                const sleeper = ((x - minX) % 5) === 0;
                if (rel === 5 || rel === 9) {
                    color = sleeper ? R.slate[3] : R.stone[3];
                } else if (rel === 6 || rel === 10) {
                    color = R.slate[0];
                } else if (sleeper && rel >= 4 && rel <= 10) {
                    color = R.timber[1];
                } else {
                    const mottle = hash2(x, rel, 23) % 7;
                    color = mottle === 0 ? R.stone[2] : (mottle === 1 ? R.timber[0] : R.stone[1]);
                }
            }
            layer.set(x, y, color);
        }
    }
    // Stout oak pit-props supporting the overhead drift cap-beam, with knee braces.
    for (const px of MINE_PROPS) {
        for (let y = rowY(px, MINE_ROWS.plate + 1); y < rowY(px, floorRow + 1); y++) {
            layer.set(px, y, R.timber[2]);
            layer.set(px + 1, y, R.timber[1]);
            layer.set(px + 2, y, R.timber[0]);
        }
        // Short diagonal knee-braces at top of each prop.
        for (let i = 1; i <= 3; i++) {
            layer.set(px - i, rowY(px - i, MINE_ROWS.plate + 1 + (4 - i)), R.timber[1]);
            layer.set(px + 2 + i, rowY(px + 2 + i, MINE_ROWS.plate + 1 + (4 - i)), R.timber[0]);
        }
    }
    // Warm miner's drift sconce mounted on the first oak prop.
    paintSconce(layer, 136, rowY(136, 144));
}

function paintMineInterior(layer) {
    const floorRow = MINE_ROWS.floor;
    // Left crystal ore-bin standing on the drift floor beside the first prop.
    const bin = new PixelLayer(layer.width, layer.height, layer.clip);
    for (let x = 129; x <= 135; x++) {
        for (let r = floorRow - 1; r <= floorRow + 4; r++) {
            const rim = r === floorRow - 1;
            const band = r === floorRow + 2;
            bin.set(x, rowY(x, r), rim ? R.timber[3] : (band ? R.slate[2] : R.timber[2]));
        }
    }
    // Faceted cyan crystals peeking over the bin rim.
    for (const [x, tall] of [[130, 3], [132, 4], [134, 2]]) {
        for (let r = floorRow - 1 - tall; r < floorRow - 1; r++) {
            bin.set(x, rowY(x, r), r === floorRow - 1 - tall ? R.seaPath[3] : R.shallowWater[2]);
        }
    }
    layer.outline(bin, INK);
    layer.stamp(bin);

    // Right oak assay workbench trestle legs under the live bench top.
    const legs = new PixelLayer(layer.width, layer.height, layer.clip);
    const bench = MINE_CUTAWAY_PROFILE.assayTable;
    const benchRow = wallRow(bench.at[0], bench.at[1]);
    for (const lx of [bench.at[0] - Math.floor(bench.width / 2) + 1, bench.at[0] + Math.ceil(bench.width / 2) - 2]) {
        for (let r = benchRow + bench.depth; r <= floorRow + 4; r++) {
            legs.set(lx, rowY(lx, r), R.timber[0]);
            legs.set(lx + 1, rowY(lx + 1, r), R.timber[1]);
        }
    }
    layer.outline(legs, INK);
    layer.stamp(legs);
}

function paintMineForeground(layer, aperture, mask, base) {
    const { width, height } = base;
    const { minX, maxX } = maskBounds(mask, width, height);
    for (let x = minX; x <= maxX; x++) {
        const col = cutColumn(mask, width, height, x);
        if (!col) continue;
        // Heavy timber cap-beam crowning the drift cutaway.
        layer.set(x, col.top, INK);
        layer.set(x, col.top + 1, R.timber[2]);
        layer.set(x, col.top + 2, R.timber[1]);
        // Rough-hewn granite floor sill.
        layer.set(x, col.bottom - 2, R.stone[3]);
        layer.set(x, col.bottom - 1, R.stone[1]);
        layer.set(x, col.bottom, INK);
    }
    // Cut granite rock jambs left and right.
    for (const [x, color] of [[minX, INK], [minX + 1, R.stone[2]], [minX + 2, R.stone[1]], [maxX - 1, R.stone[1]], [maxX, INK]]) {
        const col = cutColumn(mask, width, height, x);
        if (!col) continue;
        for (let y = col.top; y <= col.bottom; y++) layer.set(x, y, color);
    }
}

export function bakeMineCutaway({ base = readPng(join(MINE_DIR, 'base.png')) } = {}) {
    const aperture = getBuildingApertureProfile('mine');
    if (!aperture) return { errors: ['registry: mine has no aperture profile'], layers: {} };
    const errors = [];
    const notes = [];
    const stack = normalizeApertureLayers(aperture.layers);
    if (!stack?.hasRoof) errors.push('registry: mine aperture must be a 4-layer lifted-roof cutaway');
    const mask = cutawayMask(aperture.cut, base);

    const roof = cropRoof(base, mask);
    const ap = new PixelLayer(base.width, base.height, mask);
    paintMineAperture(ap, aperture, mask, base);
    const interior = new PixelLayer(base.width, base.height, mask);
    paintMineInterior(interior);
    const foreground = new PixelLayer(base.width, base.height, mask);
    paintMineForeground(foreground, aperture, mask, base);

    let uncovered = 0;
    for (let i = 0; i < mask.length; i++) if (mask[i] && ap.data[i * 4 + 3] === 0) uncovered++;
    if (uncovered) errors.push(`aperture: ${uncovered} cut texel(s) left uncovered`);
    const dims = { width: base.width, height: base.height, mask };
    errors.push(...inspectRoofLayer(roof, base, mask));
    errors.push(...inspectAuthoredLayer('aperture', ap, dims));
    errors.push(...inspectAuthoredLayer('interior', interior, dims));
    errors.push(...inspectAuthoredLayer('foreground', foreground, dims));
    errors.push(...inspectSlots(aperture, ap, aperture.slots));
    notes.push(`cut texels ${mask.reduce((sum, v) => sum + v, 0)} (sheared ${CUT.slope}), 2 slots, crystal seam at [${MINE_CUTAWAY_PROFILE.crystalSeam.at}]`);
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
    'Usage: node scripts/sprites/bake-cutaway-mine.mjs [--check] [--out=<dir>] [--help]',
    '',
    'Bakes building.mine/{roof,aperture,interior,foreground}.png (256x232, anchor [128,203]):',
    'the Crystal Assay Drift lifted-roof cutaway.',
    '',
    '  --check      Verify the on-disk layers match the deterministic bake and its invariants.',
    '  --out=<dir>  Write (or check) the layers in <dir> instead of the sprite folder.',
].join('\n');

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
    process.exit(runCutawayBakerCli({ label: 'cutaway:mine', dir: MINE_DIR, bake: bakeMineCutaway, usage: USAGE }));
}
