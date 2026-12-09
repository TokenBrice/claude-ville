#!/usr/bin/env node
// Watchtower lifted-roof Bayer cutaway baker: the Keeper's Signal Room.
//
// Writes four 288 x 384 layers beside `building.watchtower/base.png` (anchor
// [144, 320]), pixel-registered with the base and confined to the keeper's
// cottage SE slate roof and half-timbered wall (`x 114..156`, wall rows
// 282..326, slope -0.5, `BUILDING_VISUAL_REGISTRY.watchtower.aperture`):
//
//   roof.png        base.png's own slate roof and timbered wall over the cut,
//                   byte-exact (lifted on a 4 x 4 Bayer order).
//   aperture.png    half-timbered lime-plaster watch room wall with oak studs,
//                   diagonal brace, leaded harbour window, and planked floor.
//   interior.png    the keeper's log desk legs and brass compass cabinet
//                   under the live sheared tops (drawn over occupants' legs).
//   foreground.png  the overhead eave tie-beam, timber sill plate, and cut
//                   corner jambs.
//
// Zero text: signal lamps, overflow numeral stamps, and furniture tops are
// painted live by `drawWatchtowerCutaway` using pure integer `fillRect`.
//
// Usage:
//   node scripts/sprites/bake-cutaway-watchtower.mjs           # write the 4 layers
//   node scripts/sprites/bake-cutaway-watchtower.mjs --check   # verify on-disk bytes + invariants
//   node scripts/sprites/bake-cutaway-watchtower.mjs --help

import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { normalizeApertureLayers } from '../../claudeville/src/presentation/character-mode/BuildingApertureModel.js';
import { WATCHTOWER_CUTAWAY_PROFILE } from '../../claudeville/src/presentation/character-mode/BuildingCutaways.js';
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
    readPng,
    runCutawayBakerCli,
} from './bake-cutaway-command.mjs';

export const WATCHTOWER_DIR = join(BUILDINGS_DIR, 'building.watchtower');
export const WATCHTOWER_STUDS = Object.freeze([122, 134, 145]);

const CUT = WATCHTOWER_CUTAWAY_PROFILE.cut;
export const wallRow = (x, y) => y - CUT.slope * (x - CUT.x0);
export const rowY = (x, row) => Math.round(row + CUT.slope * (x - CUT.x0));
export const WATCHTOWER_ROWS = Object.freeze({
    plate: CUT.top + 1,
    floor: WATCHTOWER_CUTAWAY_PROFILE.floor.at[1],
    sill: CUT.bottom - 2,
});

function paintWatchtowerAperture(layer, aperture, mask, base) {
    const { width, height } = base;
    const { minX, maxX } = maskBounds(mask, width, height);
    const floorRow = WATCHTOWER_ROWS.floor;
    for (let x = minX; x <= maxX; x++) {
        const col = cutColumn(mask, width, height, x);
        if (!col) continue;
        for (let y = col.top; y <= col.bottom; y++) {
            const r = wallRow(x, y);
            let color;
            if (r < WATCHTOWER_ROWS.plate + 0.5) color = R.timber[0];
            else if (r < WATCHTOWER_ROWS.plate + 1.5) color = R.timber[1];
            else if (r < floorRow - 1) {
                // Warm cottage lime plaster reusing base.png's own ashlar stops.
                const mottle = hash2(x, Math.floor(r), 11) % 7;
                color = mottle === 0 ? R.ashlar[8] : R.ashlar[6];
            } else if (r < floorRow) color = R.timber[0];
            else {
                // Planked oak floor stepping along the cottage wall slope.
                const rel = Math.floor(r - floorRow);
                const plank = Math.floor(rel / 3);
                const seam = rel % 3 === 2;
                const butt = ((x - minX + plank * 5) % 11) === 0;
                color = seam || butt ? R.timber[0] : (plank % 2 === 0 ? R.timber[2] : R.timber[1]);
            }
            layer.set(x, y, color);
        }
    }
    // Vertical oak studs and a diagonal brace.
    for (const sx of WATCHTOWER_STUDS) {
        for (let y = rowY(sx, WATCHTOWER_ROWS.plate + 2); y < rowY(sx, floorRow - 1); y++) {
            layer.set(sx, y, R.timber[1]);
            layer.set(sx + 1, y, R.timber[0]);
        }
    }
    for (let i = 0; i <= 8; i++) {
        const x = WATCHTOWER_STUDS[0] + 2 + i;
        layer.set(x, rowY(x, floorRow - 3) - i, R.timber[1]);
    }
    // Small leaded harbour window between the second and third studs.
    const win = new PixelLayer(layer.width, layer.height, layer.clip);
    for (let x = 138; x <= 142; x++) {
        for (let r = 307; r <= 313; r++) {
            win.set(x, rowY(x, r), (x === 140 || r === 310) ? R.roofSlate[6] : R.slate[1]);
        }
    }
    layer.outline(win, INK);
    layer.stamp(win);
    // Brass keeper's wall sconce near the signal board bracket (reuses base trimGold).
    const sy = rowY(118, 308);
    layer.set(118, sy + 1, INK);
    layer.set(118, sy, R.timber[1]);
    layer.set(118, sy - 1, R.trimGold[2]);
    // Wall bracket anchoring the live signal-lamp board.
    const board = WATCHTOWER_CUTAWAY_PROFILE.signalBoard.at;
    layer.set(board[0] - 1, board[1] - 2, INK);
    layer.set(board[0] - 1, board[1] - 1, R.timber[0]);
    layer.set(board[0] - 2, board[1], R.timber[0]);
}

function paintWatchtowerInterior(layer) {
    const floorRow = WATCHTOWER_ROWS.floor;
    const furniture = new PixelLayer(layer.width, layer.height, layer.clip);
    // Keeper's log desk trestle legs under the live desk top.
    const desk = WATCHTOWER_CUTAWAY_PROFILE.logDesk;
    const deskRow = wallRow(desk.at[0], desk.at[1]);
    for (const lx of [desk.at[0] - 2, desk.at[0] + 2]) {
        for (let r = deskRow + desk.depth; r <= floorRow + 4; r++) {
            furniture.set(lx, rowY(lx, r), R.timber[0]);
        }
    }
    // Brass compass & spyglass pedestal cabinet on the right.
    const stand = WATCHTOWER_CUTAWAY_PROFILE.compassStand;
    const standRow = wallRow(stand.at[0], stand.at[1]);
    for (let x = stand.at[0] - 1; x <= stand.at[0] + 1; x++) {
        for (let r = standRow + stand.depth; r <= floorRow + 4; r++) {
            furniture.set(x, rowY(x, r), x === stand.at[0] ? R.timber[2] : R.timber[1]);
        }
    }
    layer.outline(furniture, INK);
    layer.stamp(furniture);
}

function paintWatchtowerForeground(layer, aperture, mask, base) {
    const { width, height } = base;
    const { minX, maxX } = maskBounds(mask, width, height);
    for (let x = minX; x <= maxX; x++) {
        const col = cutColumn(mask, width, height, x);
        if (!col) continue;
        // Sawn eave tie-beam overhead with slate roof lip.
        layer.set(x, col.top, INK);
        layer.set(x, col.top + 1, R.roofSlate[4]);
        layer.set(x, col.top + 2, R.timber[1]);
        // Stone plinth & timber sill plate at the floor lip.
        layer.set(x, col.bottom - 2, R.timber[2]);
        layer.set(x, col.bottom - 1, R.ashlar[3]);
        layer.set(x, col.bottom, INK);
    }
    // Cut corner jambs framing the room cleanly.
    for (const [x, color] of [[minX, INK], [minX + 1, R.timber[1]], [minX + 2, R.timber[2]], [maxX - 1, R.timber[1]], [maxX, INK]]) {
        const col = cutColumn(mask, width, height, x);
        if (!col) continue;
        for (let y = col.top; y <= col.bottom; y++) layer.set(x, y, color);
    }
}

export function bakeWatchtowerCutaway({ base = readPng(join(WATCHTOWER_DIR, 'base.png')) } = {}) {
    const aperture = getBuildingApertureProfile('watchtower');
    if (!aperture) return { errors: ['registry: watchtower has no aperture profile'], layers: {} };
    const errors = [];
    const notes = [];
    const stack = normalizeApertureLayers(aperture.layers);
    if (!stack?.hasRoof) errors.push('registry: watchtower aperture must be a 4-layer lifted-roof cutaway');
    const mask = cutawayMask(aperture.cut, base);

    const roof = cropRoof(base, mask);
    const ap = new PixelLayer(base.width, base.height, mask);
    paintWatchtowerAperture(ap, aperture, mask, base);
    const interior = new PixelLayer(base.width, base.height, mask);
    paintWatchtowerInterior(interior);
    const foreground = new PixelLayer(base.width, base.height, mask);
    paintWatchtowerForeground(foreground, aperture, mask, base);

    let uncovered = 0;
    for (let i = 0; i < mask.length; i++) if (mask[i] && ap.data[i * 4 + 3] === 0) uncovered++;
    if (uncovered) errors.push(`aperture: ${uncovered} cut texel(s) left uncovered`);
    const dims = { width: base.width, height: base.height, mask };
    errors.push(...inspectRoofLayer(roof, base, mask));
    errors.push(...inspectAuthoredLayer('aperture', ap, dims));
    errors.push(...inspectAuthoredLayer('interior', interior, dims));
    errors.push(...inspectAuthoredLayer('foreground', foreground, dims));
    errors.push(...inspectSlots(aperture, ap, aperture.slots));
    notes.push(`cut texels ${mask.reduce((sum, v) => sum + v, 0)} (sheared ${CUT.slope}), 2 slots, signal board at [${WATCHTOWER_CUTAWAY_PROFILE.signalBoard.at}]`);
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
    'Usage: node scripts/sprites/bake-cutaway-watchtower.mjs [--check] [--out=<dir>] [--help]',
    '',
    'Bakes building.watchtower/{roof,aperture,interior,foreground}.png (288x384, anchor [144,320]):',
    'the Keeper\'s Signal Room lifted-roof cutaway.',
    '',
    '  --check      Verify the on-disk layers match the deterministic bake and its invariants.',
    '  --out=<dir>  Write (or check) the layers in <dir> instead of the sprite folder.',
].join('\n');

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
    process.exit(runCutawayBakerCli({ label: 'cutaway:watchtower', dir: WATCHTOWER_DIR, bake: bakeWatchtowerCutaway, usage: USAGE }));
}
