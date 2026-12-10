#!/usr/bin/env node
// Wave 5-B (Spec 03 §1.2 item 5.3, Spec 04 §5.2, D6) — Archive lifted-roof
// cutaway baker: the five Repo Directory Bays and the Compaction Shelf.
//
// Writes four 336 x 240 layers beside `building.archive/base.png` (anchor
// [167, 182]), pixel-registered with the base and confined to the long lancet
// wall's cut parallelogram (`x 88..200`, slope +0.5,
// `BUILDING_VISUAL_REGISTRY.archive.aperture`):
//
//   roof.png        base.png's own nave wall, aisle roof and clerestory texels
//                   over the cut, byte-exact (lifted on a 4 x 4 Bayer order).
//   aperture.png    the nave's back wall (coursed ashlar, pilasters between the
//                   bays, three far lancets, the Loom of Days hooks), five oak
//                   Repo Directory Bay bookcases against it, the Compaction
//                   Shelf cabinet on the floor before bay 0 (sheared on the
//                   wall's +0.5 slope, inside the cut), and the flagstone
//                   floor every bay slot stands on.
//   interior.png    the five oak lecterns (cross foot, slender post, sloped
//                   book-rest with an open folio), one per bay at the slot 12
//                   texels toward the viewer from its ground lancet, drawn
//                   after the readers so each lectern occludes their legs.
//   foreground.png  the sawn sill along the wall's base line, the buttress
//                   stubs and feet framing the bays, and the end jambs.
//
// Runtime layering (BuildingSprite): aperture -> drawArchiveCutaway (Loom
// frame, shelf spines, numeral) -> readers -> interior -> foreground -> roof.
// The bookcases live in `aperture` so the live spines and the Loom hang over
// them and every reader stands in front of them.
//
// Usage:
//   node scripts/sprites/bake-cutaway-archive.mjs           # write the 4 layers
//   node scripts/sprites/bake-cutaway-archive.mjs --check   # verify on-disk bytes + invariants
//   node scripts/sprites/bake-cutaway-archive.mjs --help

import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { normalizeApertureLayers } from '../../claudeville/src/presentation/character-mode/BuildingApertureModel.js';
import { ARCHIVE_CUTAWAY_PROFILE, archiveShelfGeometry } from '../../claudeville/src/presentation/character-mode/BuildingCutaways.js';
import {
    apertureFloorY,
    getBuildingApertureProfile,
} from '../../claudeville/src/presentation/character-mode/BuildingVisualRegistry.js';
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

export const ARCHIVE_DIR = join(BUILDINGS_DIR, 'building.archive');
export const ARCHIVE_APERTURE_SOURCE = join(CUTAWAY_SOURCES_DIR, 'cutaway-archive-aperture.png');
export const ARCHIVE_INTERIOR_SOURCE = join(CUTAWAY_SOURCES_DIR, 'cutaway-archive-interior.png');

// The wall's own base line (the plinth foot between the buttresses), measured
// on base.png: y = 176 at x 88, rising with the wall at +0.5.
export const ARCHIVE_WALL_BASE = Object.freeze({ at: Object.freeze([88, 176]), slope: 0.5 });
// Bookcase heights per bay: bays 1, 2 and 3 stand under the Loom of Days.
export const ARCHIVE_BOOKCASE_HEIGHTS = Object.freeze([16, 12, 12, 12, 16]);
// Far-wall lancets (sprite x), clear of the Loom space and the bookcases.
export const ARCHIVE_FAR_LANCETS = Object.freeze([95, 110, 182]);

function wallBaseY(x) {
    return ARCHIVE_WALL_BASE.at[1] + ARCHIVE_WALL_BASE.slope * (x - ARCHIVE_WALL_BASE.at[0]);
}

export function bayCentre(bay) {
    return [Math.round(bay.at[0]), Math.round(bay.at[1])];
}

/** Bookcase box per bay: columns, and per column its bottom/top rows. */
export function archiveBookcases(aperture) {
    return ARCHIVE_CUTAWAY_PROFILE.bays.map((bay, index) => {
        const [cx] = bayCentre(bay);
        const h = ARCHIVE_BOOKCASE_HEIGHTS[index];
        const columns = [];
        for (let x = cx - 6; x <= cx + 6; x++) {
            const bottom = Math.ceil(apertureFloorY(aperture, x)) + 1;
            columns.push({ x, bottom, top: bottom - h + 1 });
        }
        return { index, cx, h, columns };
    });
}

function paintArchiveAperture(layer, aperture) {
    compositeCutawaySource(layer, ARCHIVE_APERTURE_SOURCE);
    // Keep two crisp iron hooks anchored right above the live Loom of Days frame.
    const loomWall = ARCHIVE_CUTAWAY_PROFILE.loomWall;
    const loom = loomWall.destRect;
    for (const hx of [loom.x + 3, loom.x + loom.width - 4]) {
        const hy = loom.y + Math.round((loomWall.slope || 0) * (hx - loom.x));
        layer.set(hx, hy - 3, INK);
        layer.set(hx, hy - 2, R.timber[0]);
    }
    // Sleek carved oak Compaction Shelf cabinet grounded onto the nave floor
    // with corner stiles reaching the floor line (so live compaction spines
    // rest on a solid base without floating behind lecterns 0-1).
    const shelf = ARCHIVE_CUTAWAY_PROFILE.compactionShelf;
    const shelfGeometry = archiveShelfGeometry(shelf);
    const cabinet = new PixelLayer(layer.width, layer.height, layer.clip);
    const floorWallY = (x) => Math.round(aperture.floorY + (aperture.slope || 0) * (x - aperture.cut.x0));
    for (let x = shelfGeometry.boardX0; x <= shelfGeometry.boardX1; x++) {
        const y0 = shelf.at[1] + shelfGeometry.rise(x);
        const edge = x === shelfGeometry.boardX0 || x === shelfGeometry.boardX1;
        const innerStile = (x - shelfGeometry.boardX0) % 9 === 0;
        const maxY = Math.max(y0 + shelf.spineHeight + 6, floorWallY(x));
        for (let y = y0 + shelf.spineHeight; y <= maxY; y++) {
            const rel = y - y0;
            const atBottom = y === maxY;
            let color;
            if (rel <= shelf.spineHeight + 1) color = R.timber[3];
            else if (rel === shelf.spineHeight + 2) color = R.timber[1];
            else if (atBottom) color = R.timber[0];
            else if (rel > shelf.spineHeight + 6) {
                // Grounded end legs & central stile reach the stone floor; recess shadow under bay.
                if (edge || x === shelfGeometry.boardX0 + 1 || x === shelfGeometry.boardX1 - 1 || innerStile) {
                    color = edge ? R.timber[0] : R.timber[1];
                } else {
                    continue;
                }
            } else if (edge || innerStile) color = R.timber[0];
            else color = R.timber[2];
            cabinet.set(x, y, color);
        }
    }
    for (let x = shelfGeometry.boardX0 + 4; x <= shelfGeometry.boardX1 - 3; x += 9) {
        cabinet.set(x, shelf.at[1] + shelfGeometry.rise(x) + shelf.spineHeight + 4, R.trimGold[1]);
    }
    layer.outline(cabinet, INK);
    layer.stamp(cabinet);
    return { bookcases: archiveBookcases(aperture) };
}

function paintArchiveInterior(layer) {
    compositeCutawaySource(layer, ARCHIVE_INTERIOR_SOURCE);
}

function paintArchiveForeground(layer, aperture, mask, base) {
    const { width, height } = base;
    const { minX, maxX } = maskBounds(mask, width, height);
    for (let x = minX; x <= maxX; x++) {
        const col = cutColumn(mask, width, height, x);
        const sill = Math.min(col.bottom, Math.round(wallBaseY(x)));
        // Buttress foot below the wall's base line.
        for (let y = sill + 1; y <= col.bottom; y++) layer.set(x, y, y === col.bottom ? INK : R.ashlar[4]);
        // The sawn sill.
        layer.set(x, sill, col.bottom > sill ? R.ashlar[5] : INK);
        layer.set(x, sill - 1, R.ashlar[5]);
        layer.set(x, sill - 2, R.ashlar[7]);
    }
    // Buttress stubs over each foot: the near nave wall framing the bays.
    const feet = [];
    for (let x = minX; x <= maxX; x++) {
        const col = cutColumn(mask, width, height, x);
        if (col.bottom - Math.round(wallBaseY(x)) >= 3) feet.push(x);
    }
    const runs = [];
    for (const x of feet) {
        const run = runs[runs.length - 1];
        if (run && x === run[1] + 1) run[1] = x;
        else runs.push([x, x]);
    }
    for (const [x0, x1] of runs) {
        if (x1 - x0 < 2) continue;
        const stub = new PixelLayer(layer.width, layer.height, layer.clip);
        for (let x = x0 + 1; x <= x1 - 1; x++) {
            const sill = Math.round(wallBaseY(x));
            for (let y = sill - 9; y <= sill - 3; y++) {
                stub.set(x, y, y === sill - 9 ? R.ashlar[7] : (x === x0 + 1 ? R.ashlar[6] : R.ashlar[5]));
            }
        }
        layer.outline(stub, INK);
        layer.stamp(stub);
    }
    // End jambs: the wall's sawn thickness at both ends of the cut.
    for (const [x, color] of [[minX, INK], [minX + 1, R.ashlar[6]], [maxX - 1, R.ashlar[6]], [maxX, INK]]) {
        const col = cutColumn(mask, width, height, x);
        for (let y = col.top; y <= col.bottom; y++) layer.set(x, y, color);
    }
    return runs;
}

export function bakeArchiveCutaway({ base = readPng(join(ARCHIVE_DIR, 'base.png')) } = {}) {
    const aperture = getBuildingApertureProfile('archive');
    if (!aperture) return { errors: ['registry: archive has no aperture profile'], layers: {} };
    const errors = [];
    const notes = [];
    const stack = normalizeApertureLayers(aperture.layers);
    if (!stack?.hasRoof) errors.push('registry: archive aperture must be a 4-layer lifted-roof cutaway');
    const mask = cutawayMask(aperture.cut, base);

    const roof = cropRoof(base, mask);
    const ap = new PixelLayer(base.width, base.height, mask);
    const { bookcases } = paintArchiveAperture(ap, aperture, mask, base);
    const interior = new PixelLayer(base.width, base.height, mask);
    paintArchiveInterior(interior);
    const foreground = new PixelLayer(base.width, base.height, mask);
    const buttresses = paintArchiveForeground(foreground, aperture, mask, base);

    let uncovered = 0;
    for (let i = 0; i < mask.length; i++) if (mask[i] && ap.data[i * 4 + 3] === 0) uncovered++;
    if (uncovered) errors.push(`aperture: ${uncovered} cut texel(s) left uncovered`);
    const dims = { width: base.width, height: base.height, mask };
    errors.push(...inspectRoofLayer(roof, base, mask));
    errors.push(...inspectAuthoredLayer('aperture', ap, dims));
    errors.push(...inspectAuthoredLayer('interior', interior, dims));
    errors.push(...inspectAuthoredLayer('foreground', foreground, dims));
    // Every bay slot (and its lectern) inside the cut and on the floor.
    errors.push(...inspectSlots(aperture, ap, aperture.slots));
    errors.push(...inspectSlots(aperture, ap, ARCHIVE_CUTAWAY_PROFILE.bays.map((bay) => ({ id: `lectern-${bay.index}`, at: bay.lecternAt }))));
    // Readers (24 texels tall) stand clear of their bookcase.
    for (const bookcase of bookcases) {
        const bay = ARCHIVE_CUTAWAY_PROFILE.bays[bookcase.index];
        const head = bay.at[1] - aperture.occupant.h;
        const column = bookcase.columns.find((c) => c.x === Math.round(bay.at[0]));
        if (!(column.bottom < head)) errors.push(`bay ${bookcase.index}: bookcase bottom ${column.bottom} meets the reader's head (${head})`);
    }
    notes.push(`cut texels ${mask.reduce((sum, v) => sum + v, 0)}, 5 bays, ${buttresses.length} buttress feet`);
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
    'Usage: node scripts/sprites/bake-cutaway-archive.mjs [--check] [--out=<dir>] [--help]',
    '',
    'Bakes building.archive/{roof,aperture,interior,foreground}.png (336x240, anchor [167,182]):',
    'the Spec 04 §5.2 Repo Directory Bays lifted-roof cutaway. 0 PixelLab generations.',
    '',
    '  --check      Verify the on-disk layers match the deterministic bake and its invariants.',
    '  --out=<dir>  Write (or check) the layers in <dir> instead of the sprite folder.',
].join('\n');

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
    process.exit(runCutawayBakerCli({ label: 'cutaway:archive', dir: ARCHIVE_DIR, bake: bakeArchiveCutaway, usage: USAGE }));
}
