import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PNG } from 'pngjs';
import { ART_RAMPS } from '../../claudeville/src/config/artPalette.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const PROPS_DIR = join(ROOT, 'claudeville', 'assets', 'sprites', 'props');

const HOUSE_PALETTE = new Set([
    '#060402',
    ...Object.values(ART_RAMPS).flat().map((h) => h.toLowerCase()),
]);

const STRUCTURAL_PROPS = [
    { id: 'prop.terraceCorner.inner', width: 32, height: 32, sidecars: ['material', 'occluder'], paletteLocked: true },
    { id: 'prop.terraceCorner.outer', width: 32, height: 32, sidecars: ['material', 'occluder'], paletteLocked: true },
    { id: 'prop.terraceStair.ne', width: 64, height: 48, sidecars: ['material', 'occluder'], paletteLocked: true },
    { id: 'prop.terraceStair.nw', width: 64, height: 48, sidecars: ['material', 'occluder'], paletteLocked: true },
    { id: 'prop.terraceStair.se', width: 64, height: 48, sidecars: ['material', 'occluder'], paletteLocked: true },
    { id: 'prop.terraceStair.sw', width: 64, height: 48, sidecars: ['material', 'occluder'], paletteLocked: true },
    { id: 'prop.villageGate', width: 223, height: 280, sidecars: ['emissive', 'occluder'], paletteLocked: false },
    { id: 'prop.villageGateDoors', width: 90, height: 57, sidecars: ['occluder'], paletteLocked: false },
    { id: 'prop.villageWallSeaTower', width: 94, height: 226, sidecars: ['emissive', 'occluder'], paletteLocked: false },
    { id: 'prop.wallIvyCurtain', width: 32, height: 48, sidecars: [], paletteLocked: true },
    { id: 'prop.quotaTerraceApron', width: 276, height: 164, sidecars: ['material', 'occluder'], paletteLocked: false },
    { id: 'prop.driftwood.log', width: 48, height: 48, sidecars: [], paletteLocked: true },
    { id: 'prop.lagoonSpillway', width: 256, height: 96, sidecars: ['material', 'occluder'], paletteLocked: true },
    { id: 'prop.cairn', width: 32, height: 48, sidecars: [], paletteLocked: true },
];

function readProp(filename) {
    const full = join(PROPS_DIR, filename);
    assert.ok(existsSync(full), `missing sprite: ${filename}`);
    return PNG.sync.read(readFileSync(full));
}

function hexOf(r, g, b) {
    return '#' + [r, g, b].map((v) => v.toString(16).padStart(2, '0')).join('');
}

function isMagentaFringe(r, g, b) {
    return r > 130 && b > 130 && g < 90 && (r - g) > 50 && (b - g) > 50;
}

test('all 14 terrace, perimeter stonework & shoreline props obey exact dimensions, binary alpha, and zero magenta fringe', () => {
    for (const spec of STRUCTURAL_PROPS) {
        const png = readProp(`${spec.id}.png`);
        assert.equal(png.width, spec.width, `${spec.id} width`);
        assert.equal(png.height, spec.height, `${spec.id} height`);

        let opaque = 0;
        let semiAlpha = 0;
        let magenta = 0;
        const offPalette = new Set();

        for (let i = 0; i < png.data.length; i += 4) {
            const a = png.data[i + 3];
            if (a > 0 && a < 255) semiAlpha++;
            if (a === 0) continue;
            opaque++;
            const r = png.data[i];
            const g = png.data[i + 1];
            const b = png.data[i + 2];
            if (isMagentaFringe(r, g, b)) magenta++;
            if (spec.paletteLocked) {
                const hx = hexOf(r, g, b);
                if (!HOUSE_PALETTE.has(hx)) offPalette.add(hx);
            }
        }

        assert.ok(opaque > 200, `${spec.id} must be non-empty (got ${opaque} opaque px)`);
        assert.equal(semiAlpha, 0, `${spec.id} must use binary alpha (got ${semiAlpha} semi-alpha px)`);
        assert.equal(magenta, 0, `${spec.id} must have zero magenta chroma-key fringe (got ${magenta} px)`);
        if (spec.paletteLocked) {
            assert.equal(offPalette.size, 0, `${spec.id} must be locked to ART_RAMPS + #060402; found ${[...offPalette].join(', ')}`);
        }
    }
});

test('all existing sidecar channels match dimensions and stay strictly alpha-aligned with base albedo', () => {
    for (const spec of STRUCTURAL_PROPS) {
        const base = readProp(`${spec.id}.png`);
        for (const channel of spec.sidecars) {
            const sidecar = readProp(`${spec.id}.${channel}.png`);
            assert.equal(sidecar.width, base.width, `${spec.id}.${channel} width mismatch`);
            assert.equal(sidecar.height, base.height, `${spec.id}.${channel} height mismatch`);

            let sidecarOpaque = 0;
            let outsideBase = 0;
            let mismatched = 0;
            for (let i = 0; i < base.data.length; i += 4) {
                const ba = base.data[i + 3] > 0;
                const sa = sidecar.data[i + 3] > 0;
                if (sa) sidecarOpaque++;
                if (sa && !ba) outsideBase++;
                if (ba !== sa) mismatched++;
            }

            assert.ok(sidecarOpaque > 0, `${spec.id}.${channel} must contain authored pixels`);
            assert.equal(outsideBase, 0, `${spec.id}.${channel} has ${outsideBase} pixel(s) outside base albedo silhouette`);
            if (channel === 'material' || channel === 'occluder') {
                assert.equal(mismatched, 0, `${spec.id}.${channel} alpha must match base albedo pixel-for-pixel (${mismatched} mismatches)`);
            }
        }
    }
});

test('prop.villageGate and prop.villageGateDoors align pixel-for-pixel at the gatehouse arch opening', () => {
    const gate = readProp('prop.villageGate.png');
    const doors = readProp('prop.villageGateDoors.png');

    // Manifest anchors: prop.villageGate [110, 226], prop.villageGateDoors [30, 51] (2 frames of 45x57).
    const frameW = doors.width / 2;
    assert.equal(frameW, 45, 'villageGateDoors must be a 2-frame 45x57 strip');
    const dx = 110 - 30;
    const dy = 226 - 51;

    let shutDoorPx = 0;
    let insideArchOpening = 0;
    for (let y = 0; y < doors.height; y++) {
        for (let x = 0; x < frameW; x++) {
            const da = doors.data[(y * doors.width + x) * 4 + 3];
            if (da === 0) continue;
            shutDoorPx++;
            const gx = dx + x;
            const gy = dy + y;
            assert.ok(gx >= 0 && gx < gate.width && gy >= 0 && gy < gate.height,
                `door pixel (${x},${y}) maps outside gate bounds (${gx},${gy})`);
            if (gate.data[(gy * gate.width + gx) * 4 + 3] === 0) insideArchOpening++;
        }
    }

    assert.ok(shutDoorPx > 1000, `shut door frame must be populated (got ${shutDoorPx} px)`);
    const archFillRatio = insideArchOpening / shutDoorPx;
    assert.ok(archFillRatio >= 0.75,
        `shut gate doors must register cleanly inside the transparent arch opening (got ${(archFillRatio * 100).toFixed(1)}%)`);
});

test('re-authored NB3 props respect anchor placement, parapet top-edge contract, and zero Tier-A overflow', () => {
    // prop.wallIvyCurtain drapes flush from row y=0 across its full parapet width.
    const ivy = readProp('prop.wallIvyCurtain.png');
    let topRowOpaque = 0;
    for (let x = 0; x < ivy.width; x++) {
        if (ivy.data[x * 4 + 3] === 255) topRowOpaque++;
    }
    assert.ok(topRowOpaque >= 28, `prop.wallIvyCurtain must drape flush along y=0 (got ${topRowOpaque}/${ivy.width} px)`);

    // prop.driftwood.log & prop.cairn carry #060402 outline and <= 5% Tier-A pixels.
    for (const id of ['prop.driftwood.log', 'prop.cairn']) {
        const png = readProp(`${id}.png`);
        let hasInk = false;
        let opaque = 0;
        let tierA = 0;
        for (let i = 0; i < png.data.length; i += 4) {
            if (png.data[i + 3] === 0) continue;
            opaque++;
            const r = png.data[i];
            const g = png.data[i + 1];
            const b = png.data[i + 2];
            if (r === 6 && g === 4 && b === 2) hasInk = true;
            const lum = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
            const mx = Math.max(r, g, b) / 255;
            const mn = Math.min(r, g, b) / 255;
            const sat = mx > 0 ? (mx - mn) / mx : 0;
            if (lum > 0.70 || (sat > 0.65 && mx >= 0.50)) tierA++;
        }
        assert.ok(hasInk, `${id} must include #060402 selective outline`);
        assert.ok(tierA / opaque <= 0.05, `${id} Tier-A share ${(100 * tierA / opaque).toFixed(2)}% exceeds 5%`);
    }
});
