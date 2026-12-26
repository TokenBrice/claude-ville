import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

import { BUILDING_DEFS } from '../../claudeville/src/config/buildings.js';
import { Building } from '../../claudeville/src/domain/entities/Building.js';
import { buildingCenterToWorld, tileToWorld } from '../../claudeville/src/presentation/character-mode/Projection.js';
import {
    FORGE_ARCH_ROWS,
    FORGE_OPEN_FRONT_PROFILE,
    OPEN_FRONT_PROFILES,
    TAVERN_ARCH_ROWS,
    buildOpenFrontSprites,
    getOpenFrontProfile,
    isPointInsideOpenBay,
    openFrontArchSortY,
    openFrontRearSortY,
    resolveOpenFrontDrawOrder,
    splitOpenFrontMask,
} from '../../claudeville/src/presentation/character-mode/OpenFront.js';
import {
    CURVATURE_CLASS,
    OCT_64_NORMALS,
    SURFACE_FLAGS,
    SURFACE_V1_MAX_H16,
    bakeBuildingSurfaceV1,
    checkAoMonotonicity,
    decodeOctNormal,
    encodeOctNormalId,
    mirrorOctNormalId,
    packReliefMaterialGB,
    packSurfaceV1Texel,
    seedOctNormalId,
    unpackReliefMaterialGB,
    unpackSurfaceV1Texel,
    validateMaterialFlags,
    validateSurfaceV1Buffer,
} from '../sprites/bake-depth-channels.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

// ─── 1. Surface-v1 & Oct64 Normal Baker (`bake-depth-channels.mjs`) ──────────

test('OCT_64_NORMALS: 64 unit normals round-trip cleanly with lowest-ID tie-breaking and exact flipX mirror invariance', () => {
    assert.equal(OCT_64_NORMALS.length, 64);

    for (let id = 0; id < 64; id++) {
        const [nx, ny, nz] = decodeOctNormal(id);
        const len = Math.hypot(nx, ny, nz);
        assert.ok(Math.abs(len - 1) < 1e-12, `id ${id} unit length: ${len}`);

        // Vector round-trip: re-encoding decoded normal lands on an identical unit vector
        // and picks the lowest ID on any octahedral seam tie.
        const encoded = encodeOctNormalId(nx, ny, nz);
        assert.ok(encoded >= 0 && encoded <= 63 && encoded <= id, `id ${id} lowest-ID tie: got ${encoded}`);
        const [rx, ry, rz] = decodeOctNormal(encoded);
        const dot = nx * rx + ny * ry + nz * rz;
        assert.ok(Math.abs(dot - 1) < 1e-12, `id ${id} round-trip dot ${dot}`);

        // Identity mirror (flipX = false).
        assert.equal(mirrorOctNormalId(id, false), id, `id ${id} flipX=false preserves ID`);

        // X-mirror (flipX = true) negates X and preserves Y and Z accurately.
        const mirroredId = mirrorOctNormalId(id, true);
        const [mx, my, mz] = decodeOctNormal(mirroredId);
        assert.ok(Math.abs(mx + nx) < 1e-12, `id ${id} mirror X: ${mx} vs ${-nx}`);
        assert.ok(Math.abs(my - ny) < 1e-12, `id ${id} mirror Y: ${my} vs ${ny}`);
        assert.ok(Math.abs(mz - nz) < 1e-12, `id ${id} mirror Z: ${mz} vs ${nz}`);

        // Double mirror restores the exact original vector.
        const [dmx, dmy, dmz] = decodeOctNormal(mirrorOctNormalId(mirroredId, true));
        assert.ok(Math.abs(dmx - nx) < 1e-12 && Math.abs(dmy - ny) < 1e-12 && Math.abs(dmz - nz) < 1e-12);
    }

    // Explicit tie-break checks: all 4 corners decode to [0, 0, -1], so lowest ID 0 wins.
    assert.equal(encodeOctNormalId(0, 0, -1), 0);
    // Equidistant between id 27 (-1/7,-1/7,+) and id 28 (+1/7,-1/7,+): [0, -1/7, 5/7] ties on 27 & 28 -> 27 wins.
    assert.equal(encodeOctNormalId(0, -1 / 7, 5 / 7), 27);
    // Seed forward oct ID stays in [0, 63].
    const upSeed = seedOctNormalId(0, 0, 1);
    assert.ok(upSeed >= 0 && upSeed <= 63);
    // Out-of-range IDs throw.
    assert.throws(() => decodeOctNormal(-1), RangeError);
    assert.throws(() => decodeOctNormal(64), RangeError);
    assert.throws(() => mirrorOctNormalId(64, true), RangeError);
});

test('relief material G/B encodes all 256 (ao, slope) combinations with high 2 bits of G strictly zero', () => {
    for (const normalId of [0, 1, 27, 42, 63]) {
        for (let slope = 0; slope < 16; slope++) {
            for (let ao = 0; ao < 16; ao++) {
                const { g, b } = packReliefMaterialGB({ normalId, ao, slope });
                assert.equal(g & 0xc0, 0, 'upper 2 bits of G strictly zero');
                const unpacked = unpackReliefMaterialGB(g, b);
                assert.equal(unpacked.normalId, normalId);
                assert.equal(unpacked.reservedG, 0);
                assert.equal(unpacked.ao, ao);
                assert.equal(unpacked.slope, slope);
                assert.equal(unpacked.slopeDeg, slope * 6);
            }
        }
    }
    assert.throws(() => packReliefMaterialGB({ normalId: 64, ao: 0, slope: 0 }), RangeError);
    assert.throws(() => packReliefMaterialGB({ normalId: 0, ao: 16, slope: 0 }), RangeError);
    assert.throws(() => packReliefMaterialGB({ normalId: 0, ao: 0, slope: 16 }), RangeError);

    // Forbidden flag combinations (Spec 01 §1).
    assert.equal(validateMaterialFlags(SURFACE_FLAGS.relief).ok, true);
    assert.equal(validateMaterialFlags(SURFACE_FLAGS.relief | SURFACE_FLAGS.coded).ok, true);
    assert.equal(validateMaterialFlags(SURFACE_FLAGS.relief | SURFACE_FLAGS.packed).ok, false);
    assert.equal(validateMaterialFlags(SURFACE_FLAGS.coded | SURFACE_FLAGS.packed).ok, false);
    assert.equal(validateMaterialFlags(SURFACE_FLAGS.relief, { isTerrain: true }).ok, false);
    assert.equal(validateMaterialFlags(1 << 22).ok, false);
});

test('surface-v1 texel packing enforces H16 bounds/overflow, B<=63, and all A bitfields', () => {
    // Exact 1/16 px height precision and maximum H16 = 65535.
    for (const [heightPx, expectedH16] of [[0, 0], [0.0625, 1], [12.375, 198], [255, 4080], [65535 / 16, SURFACE_V1_MAX_H16]]) {
        const packed = packSurfaceV1Texel({
            heightPx,
            normalId: 37,
            valid: true,
            protectInk: true,
            curvature: CURVATURE_CLASS.crease,
            ao: 13,
        });
        assert.equal(packed.r, expectedH16 & 255);
        assert.equal(packed.g, (expectedH16 >> 8) & 255);
        assert.equal(packed.b, 37);
        assert.equal(packed.b & 0xc0, 0);
        assert.equal(packed.a, 128 | 64 | (3 << 4) | 13);

        const unpacked = unpackSurfaceV1Texel(packed.r, packed.g, packed.b, packed.a);
        assert.equal(unpacked.h16, expectedH16);
        assert.equal(unpacked.heightPx, expectedH16 / 16);
        assert.equal(unpacked.normalId, 37);
        assert.equal(unpacked.reservedNormalBits, 0);
        assert.equal(unpacked.valid, true);
        assert.equal(unpacked.protectInk, true);
        assert.equal(unpacked.curvature, 3);
        assert.equal(unpacked.ao, 13);
    }

    // Exhaustive A bitfield verification (valid x protectInk x curvature x ao).
    for (const valid of [false, true]) {
        for (const protectInk of [false, true]) {
            for (let curvature = 0; curvature < 4; curvature++) {
                for (let ao = 0; ao < 16; ao++) {
                    const p = packSurfaceV1Texel({ heightPx: 1, normalId: 5, valid, protectInk, curvature, ao });
                    const u = unpackSurfaceV1Texel(p.r, p.g, p.b, p.a);
                    assert.equal(u.valid, valid);
                    assert.equal(u.protectInk, protectInk);
                    assert.equal(u.curvature, curvature);
                    assert.equal(u.ao, ao);
                }
            }
        }
    }

    // Reject H16 overflow and out-of-range fields.
    assert.throws(() => packSurfaceV1Texel({ heightPx: -0.1 }), RangeError);
    assert.throws(() => packSurfaceV1Texel({ heightPx: 4096 }), RangeError);
    assert.throws(() => packSurfaceV1Texel({ heightPx: Number.POSITIVE_INFINITY }), RangeError);
    assert.throws(() => packSurfaceV1Texel({ heightPx: Number.NaN }), RangeError);
    assert.throws(() => packSurfaceV1Texel({ heightPx: 1, normalId: 64 }), RangeError);
    assert.throws(() => packSurfaceV1Texel({ heightPx: 1, curvature: 4 }), RangeError);
    assert.throws(() => packSurfaceV1Texel({ heightPx: 1, ao: 16 }), RangeError);
});

test('validateSurfaceV1Buffer & bakeBuildingSurfaceV1 enforce alpha/valid/B<=63/AO monotonicity and CLI --check works', () => {
    // 6x6 synthetic building patch: transparent border, raised central wall + lower apron recess.
    const w = 6;
    const h = 6;
    const albedoData = new Uint8ClampedArray(w * h * 4);
    const occData = new Uint8ClampedArray(w * h * 4);
    const matData = new Uint8ClampedArray(w * h * 4);
    for (let y = 1; y <= 4; y++) {
        for (let x = 1; x <= 4; x++) {
            const o = (y * w + x) * 4;
            const isCrevice = y === 4 && x === 2;
            const isWallTop = y === 1 && x === 2;
            const heightPx = isCrevice ? 2 : (isWallTop ? 40 : 28);
            const face = isCrevice ? 0 : 1; // apron vs SW wall
            albedoData[o] = isCrevice ? 18 : 160;
            albedoData[o + 1] = isCrevice ? 16 : 150;
            albedoData[o + 2] = isCrevice ? 16 : 140;
            albedoData[o + 3] = 255;
            occData[o] = heightPx;
            occData[o + 1] = 255;
            occData[o + 2] = (face << 6) | Math.min(63, Math.round(heightPx / 4));
            occData[o + 3] = 255;
            matData[o] = 1; // stone
            matData[o + 3] = 255;
        }
    }

    const baked = bakeBuildingSurfaceV1({
        albedo: { width: w, height: h, data: albedoData },
        occluder: { width: w, height: h, data: occData },
        material: { width: w, height: h, data: matData },
    });
    assert.equal(baked.validation.ok, true, baked.validation.errors.join('; '));
    assert.equal(baked.validation.stats.opaquePixels, 16);
    assert.equal(baked.validation.stats.transparentPixels, 20);

    // AO monotonicity: lower crevice (2,4) must be at least as occluded as exposed top (2,1).
    const mono = checkAoMonotonicity({
        rgba: baked.surfaceData,
        width: w,
        height: h,
        pairs: [{ open: [2, 1], crevice: [2, 4] }],
    });
    assert.equal(mono.ok, true, JSON.stringify(mono.violations));
    assert.equal(checkAoMonotonicity([0, 3, 7, 15]).ok, true);
    assert.equal(checkAoMonotonicity([0, 9, 4]).ok, false);

    // Corruption checks on validateSurfaceV1Buffer.
    const badOutside = new Uint8ClampedArray(baked.surfaceData);
    badOutside[0] = 1; // H16 != 0 on transparent pixel (0,0)
    assert.equal(validateSurfaceV1Buffer(badOutside, albedoData, w, h).ok, false);

    const badB = new Uint8ClampedArray(baked.surfaceData);
    badB[(1 * w + 1) * 4 + 2] = 64; // upper 2 bits set
    assert.equal(validateSurfaceV1Buffer(badB, albedoData, w, h).ok, false);

    const badValid = new Uint8ClampedArray(baked.surfaceData);
    badValid[(1 * w + 1) * 4 + 3] &= 127; // clear valid bit on opaque texel
    assert.equal(validateSurfaceV1Buffer(badValid, albedoData, w, h).ok, false);

    // CLI mode: --help and --check --id=building.forge (in-memory, zero writes).
    const cliPath = path.join(REPO_ROOT, 'scripts', 'sprites', 'bake-depth-channels.mjs');
    const helpOut = execFileSync(process.execPath, [cliPath, '--help'], { encoding: 'utf8' });
    assert.match(helpOut, /surface-v1/);
    const checkOut = execFileSync(process.execPath, [cliPath, '--check', '--id=building.forge'], { encoding: 'utf8' });
    assert.match(checkOut, /OK building\.forge/);
});

test('OpenFront: Tavern & Forge profiles, exact RGBA byte preservation, bay containment and Forge draw order', () => {
    const tavern = getOpenFrontProfile('tavern');
    const forge = getOpenFrontProfile('building.forge');
    assert.ok(tavern && forge);
    assert.equal(tavern.frontArchRows, TAVERN_ARCH_ROWS);
    assert.equal(forge, FORGE_OPEN_FRONT_PROFILE, 'one authoritative Forge profile');
    assert.equal(forge.frontArchRows, FORGE_ARCH_ROWS);
    assert.deepEqual(forge.nativeSize, { width: 256, height: 232 });
    assert.deepEqual(forge.anchor, [128, 169]);
    assert.ok(forge.bays.some((b) => b.id === 'forge-anvil'));
    assert.ok(forge.bays.some((b) => b.id === 'forge-hearth'));

    // Exact byte preservation across splitOpenFrontMask for Forge (256x232).
    const w = 256;
    const h = 232;
    const sourceRgba = new Uint8ClampedArray(w * h * 4);
    for (let p = 0; p < w * h; p++) {
        sourceRgba[p * 4] = (p * 17) & 255;
        sourceRgba[p * 4 + 1] = (p * 31) & 255;
        sourceRgba[p * 4 + 2] = (p * 47) & 255;
        sourceRgba[p * 4 + 3] = 255;
    }
    const split = splitOpenFrontMask(w, h, forge.frontArchRows, sourceRgba);
    assert.ok(split.frontArchCount > 500, 'Forge front arch mask covers piers and lintel');
    assert.equal(split.frontArchCount + split.rearInteriorCount, w * h);
    // Both arches' interiors (x=50 and x=86 at y=170) stay in rearInterior.
    assert.equal(split.frontArchMask[170 * w + 86], 0, 'right arch stays in rearInterior');
    assert.equal(split.rearInteriorMask[170 * w + 86], 1);
    assert.equal(split.frontArchMask[150 * w + 50], 0, 'left arch stays in rearInterior');
    // The centre pier (x=64, y=150) and the oak lintel (x=80, y=120) are front arch.
    assert.equal(split.frontArchMask[150 * w + 64], 1, 'centre pier in frontArch');
    assert.equal(split.frontArchMask[120 * w + 80], 1, 'lintel in frontArch');

    for (let p = 0; p < w * h; p++) {
        assert.equal(split.frontArchMask[p] + split.rearInteriorMask[p], 1);
        const o = p * 4;
        for (let c = 0; c < 4; c++) {
            const frontByte = split.frontArchRgba[o + c];
            const rearByte = split.rearInteriorRgba[o + c];
            assert.ok(frontByte === 0 || rearByte === 0, 'strictly disjoint bytes');
            assert.equal(frontByte + rearByte, sourceRgba[o + c], 'exact zero-loss byte preservation');
        }
    }

    // Forge bay containment & draw order: agents inside Forge bay sort BEHIND frontArch and IN FRONT of rearInterior.
    const forgeDef = BUILDING_DEFS.find((d) => d.type === 'forge');
    const forgeBuilding = new Building(forgeDef);
    const forgeAnchor = buildingCenterToWorld(forgeBuilding);

    for (const bay of forge.bays) {
        const bayWorld = tileToWorld(bay.tile.tileX, bay.tile.tileY);
        assert.equal(isPointInsideOpenBay('forge', bayWorld, forgeAnchor), true, `${bay.id} inside Forge bay`);
        const drawOrder = resolveOpenFrontDrawOrder('forge', bayWorld, forgeAnchor);
        assert.equal(drawOrder.insideBay, true);
        assert.deepEqual(drawOrder.order, ['rearInterior', 'agent', 'frontArch'], `${bay.id} sandwiches between rearInterior and frontArch`);
        assert.ok(drawOrder.rearInteriorSortY < drawOrder.agentSortY);
        assert.ok(drawOrder.agentSortY < drawOrder.frontArchSortY);
    }

    // Agent outside Forge in the yard renders IN FRONT of the front arch.
    const forgeYard = tileToWorld(27.5, 29.5);
    assert.equal(isPointInsideOpenBay('forge', forgeYard, forgeAnchor), false);
    const yardOrder = resolveOpenFrontDrawOrder('forge', forgeYard, forgeAnchor);
    assert.deepEqual(yardOrder.order, ['rearInterior', 'frontArch', 'agent']);
    assert.ok(openFrontRearSortY('forge', forgeYard.x, forgeAnchor) < openFrontArchSortY('forge', forgeYard.x, forgeAnchor));

    // Generalized StaticPropSprite column occlusion builder for both Tavern and Forge.
    const tavernDef = BUILDING_DEFS.find((d) => d.type === 'tavern');
    const tavernBuilding = new Building(tavernDef);
    const mockAssets = {
        get: (id) => (id === 'building.tavern' ? { width: 296, height: 288 } : { width: 256, height: 232 }),
        getAnchor: (id) => (id === 'building.tavern' ? [158, 218] : [128, 169]),
        getEntry: () => ({ materialClass: 'stone' }),
    };

    const [tavernSprite] = buildOpenFrontSprites({ buildingId: 'tavern', building: tavernBuilding, assets: mockAssets });
    const [forgeSprite] = buildOpenFrontSprites({ buildingId: 'forge', building: forgeBuilding, assets: mockAssets });
    assert.ok(tavernSprite.occlusionColumns.length > 4);
    assert.ok(forgeSprite.occlusionColumns.length > 4);

    // Forge anvil occupant paints before its matching frontArch column; yard actor paints after it.
    const anvilPos = tileToWorld(forge.bays[1].tile.tileX, forge.bays[1].tile.tileY);
    const anvilCol = forgeSprite.occlusionColumns.find(
        (col) => anvilPos.x - forgeSprite.x >= col.left && anvilPos.x - forgeSprite.x < col.right,
    );
    assert.ok(anvilCol && anvilCol.sortY > anvilPos.y, 'anvil occupant renders behind front arch column');

    const yardCol = forgeSprite.occlusionColumns.find(
        (col) => forgeYard.x - forgeSprite.x >= col.left && forgeYard.x - forgeSprite.x < col.right,
    );
    assert.ok(yardCol && yardCol.sortY < forgeYard.y, 'yard occupant renders in front of front arch column');
    assert.equal(Object.keys(OPEN_FRONT_PROFILES).includes('tavern'), true);
    assert.equal(Object.keys(OPEN_FRONT_PROFILES).includes('forge'), true);
});
