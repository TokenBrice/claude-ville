import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { PNG } from 'pngjs';
import { ART_RAMPS } from '../../claudeville/src/config/artPalette.js';
import { isTierAColor } from '../sprites/finish-nb3.mjs';

const REPO_ROOT = fileURLToPath(new URL('../..', import.meta.url));
const VEG_DIR = join(REPO_ROOT, 'claudeville/assets/sprites/vegetation');

const GROUND_VEG_SPRITES = [
    { id: 'veg.boulder.granite.large', width: 64, height: 64, minBottomY: 50, maxBottomY: 60 },
    { id: 'veg.boulder.granite.small', width: 32, height: 32, minBottomY: 24, maxBottomY: 30 },
    { id: 'veg.boulder.mossy.large', width: 64, height: 64, minBottomY: 48, maxBottomY: 58 },
    { id: 'veg.boulder.mossy.small', width: 32, height: 32, minBottomY: 24, maxBottomY: 30 },
    { id: 'veg.bramblePatch', width: 48, height: 40, minBottomY: 29, maxBottomY: 36 },
    { id: 'veg.cattailClump', width: 32, height: 48, minBottomY: 40, maxBottomY: 46 },
    { id: 'veg.fernCluster', width: 52, height: 40, minBottomY: 33, maxBottomY: 39 },
    { id: 'veg.flower.a', width: 22, height: 26, minBottomY: 21, maxBottomY: 25 },
    { id: 'veg.flower.b', width: 24, height: 26, minBottomY: 21, maxBottomY: 25 },
    { id: 'veg.flower.c', width: 25, height: 25, minBottomY: 20, maxBottomY: 24 },
    { id: 'veg.flowerBed', width: 48, height: 40, minBottomY: 33, maxBottomY: 39 },
    { id: 'veg.hedge', width: 32, height: 32, minBottomY: 26, maxBottomY: 31 },
    { id: 'veg.hedgerow', width: 64, height: 48, minBottomY: 31, maxBottomY: 40 },
    { id: 'veg.lilypad', width: 32, height: 32, minBottomY: 21, maxBottomY: 28 },
    { id: 'veg.planter', width: 32, height: 32, minBottomY: 27, maxBottomY: 31 },
    { id: 'veg.reedClump', width: 32, height: 48, minBottomY: 39, maxBottomY: 46 },
    { id: 'veg.root.arch', width: 64, height: 64, minBottomY: 54, maxBottomY: 62 },
    { id: 'veg.standingStone.mossy', width: 48, height: 48, minBottomY: 40, maxBottomY: 46 },
];

function buildHousePaletteSet() {
    const allowed = new Set(['060402']);
    for (const ramp of Object.values(ART_RAMPS)) {
        for (const hex of ramp) {
            allowed.add(hex.replace(/^#/, '').toLowerCase());
        }
    }
    return allowed;
}

const HOUSE_PALETTE = buildHousePaletteSet();

function hexKey(r, g, b) {
    return ((r << 16) | (g << 8) | b).toString(16).padStart(6, '0');
}

test('all 18 non-tree ground-cover vegetation sprites meet pixel-art, palette, alpha, and grounding contracts', () => {
    assert.equal(GROUND_VEG_SPRITES.length, 18);

    for (const spec of GROUND_VEG_SPRITES) {
        const filePath = join(VEG_DIR, `${spec.id}.png`);
        assert.equal(existsSync(filePath), true, `${spec.id}: PNG must exist`);

        const png = PNG.sync.read(readFileSync(filePath));
        assert.equal(png.width, spec.width, `${spec.id}: expected width ${spec.width}, got ${png.width}`);
        assert.equal(png.height, spec.height, `${spec.id}: expected height ${spec.height}, got ${png.height}`);

        const colors = new Set();
        let opaqueCount = 0;
        let semiAlphaCount = 0;
        let tierACount = 0;
        let magentaFringeCount = 0;
        let offPaletteCount = 0;
        let maxY = -1;

        for (let y = 0; y < png.height; y++) {
            for (let x = 0; x < png.width; x++) {
                const i = (y * png.width + x) * 4;
                const r = png.data[i];
                const g = png.data[i + 1];
                const b = png.data[i + 2];
                const a = png.data[i + 3];

                if (a !== 0 && a !== 255) semiAlphaCount++;
                if (a === 255) {
                    opaqueCount++;
                    if (y > maxY) maxY = y;
                    const key = hexKey(r, g, b);
                    colors.add(key);
                    if (!HOUSE_PALETTE.has(key)) offPaletteCount++;
                    if (isTierAColor(r, g, b)) tierACount++;
                    if (r > 180 && b > 180 && g < 100 && Math.min(r, b) - g > 90) {
                        magentaFringeCount++;
                    }
                }
            }
        }

        // Binary alpha & non-empty silhouette
        assert.equal(semiAlphaCount, 0, `${spec.id}: must have strict binary alpha (0 or 255)`);
        assert.ok(opaqueCount > 20, `${spec.id}: must be non-empty (got ${opaqueCount} opaque px)`);

        // Grounded baseline
        assert.ok(
            maxY >= spec.minBottomY && maxY <= spec.maxBottomY,
            `${spec.id}: bottomY ${maxY} outside expected [${spec.minBottomY}, ${spec.maxBottomY}]`,
        );

        // Transparent outer corners & non-cube fill ratio
        const corners = [
            [0, 0],
            [png.width - 1, 0],
            [0, png.height - 1],
            [png.width - 1, png.height - 1],
        ];
        for (const [cx, cy] of corners) {
            const alpha = png.data[(cy * png.width + cx) * 4 + 3];
            assert.equal(alpha, 0, `${spec.id}: outer corner (${cx},${cy}) must be transparent`);
        }
        const fillRatio = opaqueCount / (png.width * png.height);
        assert.ok(fillRatio < 0.72, `${spec.id}: fillRatio ${fillRatio.toFixed(3)} must stay below 0.72`);

        // Zero magenta fringe & house palette compliance
        assert.equal(magentaFringeCount, 0, `${spec.id}: must have zero magenta fringe pixels`);
        assert.equal(offPaletteCount, 0, `${spec.id}: all opaque pixels must belong to ART_RAMPS + #060402 ink`);
        assert.ok(colors.size <= 32, `${spec.id}: colour count ${colors.size} exceeds vegetation cap 32`);
        assert.ok(tierACount / opaqueCount <= 0.05, `${spec.id}: Tier-A share exceeds 5%`);
    }
});
