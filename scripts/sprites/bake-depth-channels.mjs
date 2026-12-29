#!/usr/bin/env node
// Wave 5-B — WebGPU `surface-v1` height + oct64 normal & relief-material baker
// (Spec 01 §1: `01-gpu-terrain-contract.md` lines 47-65).
//
// Format contracts:
//   1. Shared versioned 64x3 octahedral normal table (`OCT_64_NORMALS`):
//      Seeded by inverse-octahedral decoding at grid points u,v = 2*q/7 - 1
//      for q = 0..7, id = (v3 << 3) | u3, normalized to unit length.
//      Offline encoding uses nearest dot product with `OCT_64_NORMALS`,
//      strictly selecting the lowest ID on tie.
//   2. WebGPU `surface-v1` RGBA8 raw integer texel:
//        H16 = Math.round(16 * heightPx) in [0, 65535] (overflow throws)
//        R = H16 & 255
//        G = (H16 >> 8) & 255
//        B = normalId & 63  (upper 2 bits strictly zero)
//        A = (valid ? 128 : 0) | (protectInk ? 64 : 0) | ((curvature & 3) << 4) | (ao & 15)
//   3. Sprite relief material G/B channels (flag bit 17 = 131072):
//        G = normalId & 63  (upper 2 bits strictly zero)
//        B = ((slope & 15) << 4) | (ao & 15)  (slope in 6-degree steps 0..90 deg)
//
// CLI usage:
//   node scripts/sprites/bake-depth-channels.mjs --help
//   node scripts/sprites/bake-depth-channels.mjs --check --id=building.forge
//   node scripts/sprites/bake-depth-channels.mjs --id=building.forge --out=/tmp/preview

import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { encodePng, readPng, samePixels } from './lib/png.mjs';

export const DEFAULT_PHOTOMETRIC_DIR = join(dirname(fileURLToPath(import.meta.url)), 'sources', 'photometric');

export const PHOTOMETRIC_STANDING_TARGETS = Object.freeze([
    { id: 'veg.tree.ash.world', relPath: 'vegetation/veg.tree.ash.world.png' },
    { id: 'veg.tree.oak.large', relPath: 'vegetation/veg.tree.oak.large.png' },
    { id: 'veg.tree.oak.tall', relPath: 'vegetation/veg.tree.oak.tall.png' },
    { id: 'veg.tree.oak.large.b', relPath: 'vegetation/veg.tree.oak.large.b.png' },
    { id: 'veg.tree.maple.large', relPath: 'vegetation/veg.tree.maple.large.png' },
    { id: 'veg.tree.maple.tall', relPath: 'vegetation/veg.tree.maple.tall.png' },
    { id: 'veg.tree.birch.large', relPath: 'vegetation/veg.tree.birch.large.png' },
    { id: 'veg.tree.birch.tall', relPath: 'vegetation/veg.tree.birch.tall.png' },
    { id: 'veg.tree.willow.large', relPath: 'vegetation/veg.tree.willow.large.png' },
    { id: 'veg.tree.willow.tall', relPath: 'vegetation/veg.tree.willow.tall.png' },
    { id: 'veg.tree.pine.large', relPath: 'vegetation/veg.tree.pine.large.png' },
    { id: 'veg.tree.pine.tall', relPath: 'vegetation/veg.tree.pine.tall.png' },
    { id: 'veg.tree.pine.tall.b', relPath: 'vegetation/veg.tree.pine.tall.b.png' },
    { id: 'veg.tree.poplar.tall', relPath: 'vegetation/veg.tree.poplar.tall.png' },
    { id: 'veg.tree.poplar.tall.b', relPath: 'vegetation/veg.tree.poplar.tall.b.png' },
    { id: 'prop.plazaFountain', relPath: 'props/prop.plazaFountain.png' },
    { id: 'prop.villageGate', relPath: 'props/prop.villageGate.png' },
    { id: 'prop.villageWallSeaTower', relPath: 'props/prop.villageWallSeaTower.png' },
    { id: 'prop.beaconRock', relPath: 'props/prop.beaconRock.png' },
    { id: 'prop.reefWreck', relPath: 'props/prop.reefWreck.png' },
    { id: 'prop.seaStack.a', relPath: 'props/prop.seaStack.a.png' },
    { id: 'bridge.landmark.civic.ns', relPath: 'bridges/bridge.landmark.civic.ns.png' },
    { id: 'bridge.landmark.rustic.ns', relPath: 'bridges/bridge.landmark.rustic.ns.png' },
    { id: 'bridge.landmark.farm.ew', relPath: 'bridges/bridge.landmark.farm.ew.png' },
    { id: 'bridge.ew', relPath: 'bridges/bridge.ew.png' },
    { id: 'prop.windmill', relPath: 'props/prop.windmill.png' },
    { id: 'prop.quotaTerraceApron', relPath: 'props/prop.quotaTerraceApron.png' },
    { id: 'prop.quotaPillar', relPath: 'props/prop.quotaPillar.png' },
    { id: 'prop.seaStack.b', relPath: 'props/prop.seaStack.b.png' },
    { id: 'prop.seaStack.c', relPath: 'props/prop.seaStack.c.png' },
    { id: 'veg.tree.oak.small', relPath: 'vegetation/veg.tree.oak.small.png' },
    { id: 'veg.tree.willow.small', relPath: 'vegetation/veg.tree.willow.small.png' },
    { id: 'veg.tree.birch.small', relPath: 'vegetation/veg.tree.birch.small.png' },
    { id: 'veg.boulder.mossy.large', relPath: 'vegetation/veg.boulder.mossy.large.png' },
    { id: 'veg.boulder.granite.large', relPath: 'vegetation/veg.boulder.granite.large.png' },
    { id: 'veg.root.arch', relPath: 'vegetation/veg.root.arch.png' },
    { id: 'veg.standingStone.mossy', relPath: 'vegetation/veg.standingStone.mossy.png' },
    { id: 'prop.well', relPath: 'props/prop.well.png' },
    { id: 'prop.lakeShrine', relPath: 'props/prop.lakeShrine.png' },
    { id: 'prop.archiveCistern', relPath: 'props/prop.archiveCistern.png' },
    { id: 'prop.runeFountain', relPath: 'props/prop.runeFountain.png' },
    { id: 'prop.runeBrazier', relPath: 'props/prop.runeBrazier.png' },
    { id: 'prop.plazaBrazier', relPath: 'props/prop.plazaBrazier.png' },
    { id: 'prop.plazaBrazier.lit', relPath: 'props/prop.plazaBrazier.lit.png' },
    { id: 'prop.repoStone.cairn', relPath: 'props/prop.repoStone.cairn.png' },
    { id: 'prop.repoStone.stone', relPath: 'props/prop.repoStone.stone.png' },
    { id: 'prop.repoStone.pillar', relPath: 'props/prop.repoStone.pillar.png' },
    { id: 'prop.repoStone.obelisk', relPath: 'props/prop.repoStone.obelisk.png' },
    { id: 'prop.marketStall', relPath: 'props/prop.marketStall.png' },
    { id: 'prop.marketStall.ochre', relPath: 'props/prop.marketStall.ochre.png' },
    { id: 'prop.marketStall.canvas', relPath: 'props/prop.marketStall.canvas.png' },
    { id: 'prop.marketStall.bread', relPath: 'props/prop.marketStall.bread.png' },
    { id: 'prop.farm.hayWagon', relPath: 'props/prop.farm.hayWagon.png' },
    { id: 'prop.farm.dovecote', relPath: 'props/prop.farm.dovecote.png' },
    // Winter tree sheets (FoliageRenderer treeStateKey): 14 deciduous `.bare`
    // and 4 snow-laden conifer / world-ash `.snow` pages.
    { id: 'veg.tree.oak.large.bare', relPath: 'vegetation/veg.tree.oak.large.bare.png' },
    { id: 'veg.tree.oak.tall.bare', relPath: 'vegetation/veg.tree.oak.tall.bare.png' },
    { id: 'veg.tree.oak.large.b.bare', relPath: 'vegetation/veg.tree.oak.large.b.bare.png' },
    { id: 'veg.tree.oak.small.bare', relPath: 'vegetation/veg.tree.oak.small.bare.png' },
    { id: 'veg.tree.maple.large.bare', relPath: 'vegetation/veg.tree.maple.large.bare.png' },
    { id: 'veg.tree.maple.tall.bare', relPath: 'vegetation/veg.tree.maple.tall.bare.png' },
    { id: 'veg.tree.birch.large.bare', relPath: 'vegetation/veg.tree.birch.large.bare.png' },
    { id: 'veg.tree.birch.tall.bare', relPath: 'vegetation/veg.tree.birch.tall.bare.png' },
    { id: 'veg.tree.birch.small.bare', relPath: 'vegetation/veg.tree.birch.small.bare.png' },
    { id: 'veg.tree.willow.large.bare', relPath: 'vegetation/veg.tree.willow.large.bare.png' },
    { id: 'veg.tree.willow.tall.bare', relPath: 'vegetation/veg.tree.willow.tall.bare.png' },
    { id: 'veg.tree.willow.small.bare', relPath: 'vegetation/veg.tree.willow.small.bare.png' },
    { id: 'veg.tree.poplar.tall.bare', relPath: 'vegetation/veg.tree.poplar.tall.bare.png' },
    { id: 'veg.tree.poplar.tall.b.bare', relPath: 'vegetation/veg.tree.poplar.tall.b.bare.png' },
    { id: 'veg.tree.ash.world.snow', relPath: 'vegetation/veg.tree.ash.world.snow.png' },
    { id: 'veg.tree.pine.large.snow', relPath: 'vegetation/veg.tree.pine.large.snow.png' },
    { id: 'veg.tree.pine.tall.snow', relPath: 'vegetation/veg.tree.pine.tall.snow.png' },
    { id: 'veg.tree.pine.tall.b.snow', relPath: 'vegetation/veg.tree.pine.tall.b.snow.png' },
]);

export const SURFACE_V1_HEIGHT_SCALE = 16;
export const SURFACE_V1_MAX_H16 = 65535;
export const RELIEF_SLOPE_STEP_DEG = 6;

export const CURVATURE_CLASS = Object.freeze({
    flat: 0,
    convex: 1,
    concave: 2,
    crease: 3,
});

// Flag bits from Spec 01 §1 for asset validation.
export const SURFACE_FLAGS = Object.freeze({
    coded: 16,
    packed: 32,
    relief: 131072,
    surfaceV1: 262144,
    reservedMask: (~((1 << 22) - 1)) >>> 0,
});

function signNonZero(value) {
    return value >= 0 ? 1 : -1;
}

function normalize3(x, y, z) {
    const len = Math.hypot(x, y, z);
    if (!(len > 0)) return [0, 0, 1];
    return [x / len, y / len, z / len];
}

// Inverse octahedral projection from grid point (u, v) in [-1, 1]^2 to unit 3D normal.
function inverseOctahedral(u, v) {
    let x = u;
    let y = v;
    const z = 1 - Math.abs(u) - Math.abs(v);
    if (z < 0) {
        const ox = x;
        const oy = y;
        x = (1 - Math.abs(oy)) * signNonZero(ox);
        y = (1 - Math.abs(ox)) * signNonZero(oy);
    }
    return normalize3(x, y, z);
}

function buildOct64Table() {
    const table = [];
    for (let v3 = 0; v3 < 8; v3++) {
        const v = (2 * v3) / 7 - 1;
        for (let u3 = 0; u3 < 8; u3++) {
            const u = (2 * u3) / 7 - 1;
            const [nx, ny, nz] = inverseOctahedral(u, v);
            table.push(Object.freeze([nx, ny, nz]));
        }
    }
    return Object.freeze(table);
}

/**
 * Shared versioned 64x3 unit normal lookup table seeded by the 8x8
 * inverse-octahedral grid `2*q/7 - 1`, `q = 0..7`, `id = (v3 << 3) | u3`.
 */
export const OCT_64_NORMALS = buildOct64Table();

/**
 * Closed-form forward octahedral seed ID (Spec 01 §1):
 * projects unit normal by L1 norm, folds lower hemisphere via signNonZero,
 * quantizes each component with `clamp(round((p+1)*3.5), 0, 7)`.
 */
export function seedOctNormalId(nx, ny, nz) {
    const [x, y, z] = normalize3(Number(nx) || 0, Number(ny) || 0, Number(nz) || 0);
    const l1 = Math.abs(x) + Math.abs(y) + Math.abs(z) || 1;
    let px = x / l1;
    let py = y / l1;
    if (z < 0) {
        const ox = px;
        const oy = py;
        px = (1 - Math.abs(oy)) * signNonZero(ox);
        py = (1 - Math.abs(ox)) * signNonZero(oy);
    }
    const u3 = Math.max(0, Math.min(7, Math.round((px + 1) * 3.5)));
    const v3 = Math.max(0, Math.min(7, Math.round((py + 1) * 3.5)));
    return (v3 << 3) | u3;
}

/**
 * Encode a 3D normal into an `oct64` ID (0..63) by exact nearest dot product
 * against `OCT_64_NORMALS`, strictly breaking ties in favor of the lowest ID.
 */
export function encodeOctNormalId(nx, ny, nz) {
    const [x, y, z] = normalize3(Number(nx) || 0, Number(ny) || 0, Number(nz) || 0);
    let bestId = 0;
    let bestDot = -Infinity;
    // Tie epsilon keeps floating-point dot equality exact in favor of lowest ID.
    const TIE_EPS = 1e-12;
    for (let id = 0; id < OCT_64_NORMALS.length; id++) {
        const n = OCT_64_NORMALS[id];
        const dot = x * n[0] + y * n[1] + z * n[2];
        if (dot > bestDot + TIE_EPS) {
            bestDot = dot;
            bestId = id;
        }
    }
    return bestId;
}

/**
 * Decode an `oct64` ID (0..63) into its unit normal `[nx, ny, nz]`.
 */
export function decodeOctNormal(id) {
    const idx = Number(id);
    if (!Number.isInteger(idx) || idx < 0 || idx > 63) {
        throw new RangeError(`oct64 normal ID must be an integer in [0, 63], got ${id}`);
    }
    const [nx, ny, nz] = OCT_64_NORMALS[idx];
    return [nx, ny, nz];
}

/**
 * Mirror an `oct64` normal ID across the X axis (`flipX = true` negates the
 * decoded normal's X component and re-encodes against `OCT_64_NORMALS`).
 */
export function mirrorOctNormalId(id, flipX = false) {
    const idx = Number(id);
    if (!Number.isInteger(idx) || idx < 0 || idx > 63) {
        throw new RangeError(`oct64 normal ID must be an integer in [0, 63], got ${id}`);
    }
    if (!flipX) return idx;
    const [nx, ny, nz] = OCT_64_NORMALS[idx];
    return encodeOctNormalId(-nx, ny, nz);
}

/**
 * Pack one WebGPU `surface-v1` RGBA8 texel (Spec 01 §1).
 * Throws `RangeError` on `H16` overflow or out-of-range fields.
 */
export function packSurfaceV1Texel({
    heightPx = 0,
    normalId = 0,
    valid = true,
    protectInk = false,
    curvature = 0,
    ao = 0,
} = {}) {
    const numericHeight = Number(heightPx);
    if (!Number.isFinite(numericHeight)) {
        throw new RangeError(`surface-v1 heightPx must be finite, got ${heightPx}`);
    }
    const h16 = Math.round(SURFACE_V1_HEIGHT_SCALE * numericHeight);
    if (h16 < 0 || h16 > SURFACE_V1_MAX_H16) {
        throw new RangeError(`surface-v1 H16 overflow: heightPx=${heightPx} -> H16=${h16} outside [0, ${SURFACE_V1_MAX_H16}]`);
    }
    if (!Number.isInteger(normalId) || normalId < 0 || normalId > 63) {
        throw new RangeError(`surface-v1 normalId must be an integer in [0, 63], got ${normalId}`);
    }
    if (!Number.isInteger(curvature) || curvature < 0 || curvature > 3) {
        throw new RangeError(`surface-v1 curvature must be an integer in [0, 3], got ${curvature}`);
    }
    if (!Number.isInteger(ao) || ao < 0 || ao > 15) {
        throw new RangeError(`surface-v1 ao must be an integer in [0, 15], got ${ao}`);
    }

    const r = h16 & 255;
    const g = (h16 >> 8) & 255;
    const b = normalId & 63;
    const a = (valid ? 128 : 0) | (protectInk ? 64 : 0) | ((curvature & 3) << 4) | (ao & 15);
    return { r, g, b, a };
}

/**
 * Unpack one WebGPU `surface-v1` RGBA8 texel.
 */
export function unpackSurfaceV1Texel(r, g, b, a) {
    let rb = r;
    let gb = g;
    let bb = b;
    let ab = a;
    if (r && typeof r === 'object') {
        if (Array.isArray(r) || ArrayBuffer.isView(r)) {
            [rb, gb, bb, ab] = r;
        } else {
            ({ r: rb, g: gb, b: bb, a: ab } = r);
        }
    }
    const h16 = (rb & 255) | ((gb & 255) << 8);
    return {
        h16,
        heightPx: h16 / SURFACE_V1_HEIGHT_SCALE,
        normalId: bb & 63,
        reservedNormalBits: (bb >> 6) & 3,
        valid: Boolean(ab & 128),
        protectInk: Boolean(ab & 64),
        curvature: (ab >> 4) & 3,
        ao: ab & 15,
    };
}

/**
 * Pack sprite relief material G and B bytes (Spec 01 §1, flag 131072):
 *   G low 6 = oct64 normal ID (high 2 strictly zero)
 *   B low 4 = AO occlusion (0 unoccluded .. 15 darkest)
 *   B high 4 = slope (0..15, 6-degree steps from horizontal)
 */
export function packReliefMaterialGB({ normalId = 0, ao = 0, slope = 0 } = {}) {
    if (!Number.isInteger(normalId) || normalId < 0 || normalId > 63) {
        throw new RangeError(`relief normalId must be an integer in [0, 63], got ${normalId}`);
    }
    if (!Number.isInteger(ao) || ao < 0 || ao > 15) {
        throw new RangeError(`relief ao must be an integer in [0, 15], got ${ao}`);
    }
    if (!Number.isInteger(slope) || slope < 0 || slope > 15) {
        throw new RangeError(`relief slope must be an integer in [0, 15], got ${slope}`);
    }
    return {
        g: normalId & 63,
        b: ((slope & 15) << 4) | (ao & 15),
    };
}

/**
 * Unpack sprite relief material G and B bytes.
 */
export function unpackReliefMaterialGB(g, b) {
    const gb = g & 255;
    const bb = b & 255;
    const slope = (bb >> 4) & 15;
    return {
        normalId: gb & 63,
        reservedG: (gb >> 6) & 3,
        ao: bb & 15,
        slope,
        slopeDeg: slope * RELIEF_SLOPE_STEP_DEG,
    };
}

/**
 * Validate forbidden flag combinations from Spec 01 §1:
 * reject relief+32, coded+32, terrain+relief, or reserved bits 22..31 set.
 */
export function validateMaterialFlags(flags, { isTerrain = false } = {}) {
    const f = Number(flags) >>> 0;
    const errors = [];
    const hasCoded = Boolean(f & SURFACE_FLAGS.coded);
    const hasPacked = Boolean(f & SURFACE_FLAGS.packed);
    const hasRelief = Boolean(f & SURFACE_FLAGS.relief);
    if (hasRelief && hasPacked) errors.push('forbidden flag combination: relief + packed (32)');
    if (hasCoded && hasPacked) errors.push('forbidden flag combination: coded (16) + packed (32)');
    if (isTerrain && hasRelief) errors.push('forbidden flag combination: terrain + relief');
    if (f & SURFACE_FLAGS.reservedMask) errors.push('reserved flag bits 22..31 must be zero');
    return { ok: errors.length === 0, errors };
}

/**
 * AO monotonicity check helper: verifies that AO values increase monotonically
 * (0 unoccluded -> 15 darkest) either along a sequence of ordered samples or
 * across `{ open: [x, y], crevice: [x, y] }` probe pairs in a `surface-v1` RGBA buffer.
 */
export function checkAoMonotonicity(input) {
    const violations = [];
    if (Array.isArray(input)) {
        for (let i = 1; i < input.length; i++) {
            const prev = typeof input[i - 1] === 'object' ? Number(input[i - 1]?.ao) : Number(input[i - 1]);
            const curr = typeof input[i] === 'object' ? Number(input[i]?.ao) : Number(input[i]);
            if (!(curr >= prev)) {
                violations.push({ index: i, prev, curr });
            }
        }
        return { ok: violations.length === 0, violations };
    }
    if (input && typeof input === 'object' && input.rgba && Array.isArray(input.pairs)) {
        const { rgba, width, height, pairs } = input;
        const aoAt = (x, y) => {
            if (x < 0 || y < 0 || x >= width || y >= height) return NaN;
            return rgba[(y * width + x) * 4 + 3] & 15;
        };
        for (let i = 0; i < pairs.length; i++) {
            const pair = pairs[i];
            const openAo = aoAt(pair.open[0], pair.open[1]);
            const creviceAo = aoAt(pair.crevice[0], pair.crevice[1]);
            if (!(creviceAo >= openAo)) {
                violations.push({ index: i, open: pair.open, crevice: pair.crevice, openAo, creviceAo });
            }
        }
        return { ok: violations.length === 0, violations };
    }
    throw new TypeError('checkAoMonotonicity expects an array of AO samples or { rgba, width, height, pairs }');
}

/**
 * Validate a `surface-v1` RGBA8 buffer against its paired albedo RGBA8 buffer:
 *   - Outside alpha (`albedo.A === 0`): `H16 === 0 && A === 0` (and `B === 0`).
 *   - Everywhere: `B <= 63` (upper 2 bits strictly zero).
 *   - Covered texels (`albedo.A > 0`): valid bit (`A & 128`) set.
 */
export function validateSurfaceV1Buffer(rgba, albedoRgba, width, height) {
    const w = Math.trunc(Number(width));
    const h = Math.trunc(Number(height));
    const expectedBytes = w * h * 4;
    const errors = [];
    if (!rgba || rgba.length !== expectedBytes) {
        errors.push(`surface buffer length ${rgba?.length ?? 0} !== expected ${expectedBytes}`);
    }
    if (!albedoRgba || albedoRgba.length !== expectedBytes) {
        errors.push(`albedo buffer length ${albedoRgba?.length ?? 0} !== expected ${expectedBytes}`);
    }
    if (errors.length) {
        return { ok: false, errors, stats: null };
    }

    let opaquePixels = 0;
    let transparentPixels = 0;
    let maxH16 = 0;
    let minAo = 15;
    let maxAo = 0;
    let inkProtectedPixels = 0;
    const MAX_ERRORS = 32;

    for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
            const o = (y * w + x) * 4;
            const r = rgba[o];
            const g = rgba[o + 1];
            const b = rgba[o + 2];
            const a = rgba[o + 3];
            const h16 = r | (g << 8);
            const alpha = albedoRgba[o + 3];

            if (b > 63 && errors.length < MAX_ERRORS) {
                errors.push(`(${x},${y}): B=${b} has reserved upper bits set (>63)`);
            }

            if (alpha === 0) {
                transparentPixels++;
                if ((h16 !== 0 || a !== 0 || b !== 0) && errors.length < MAX_ERRORS) {
                    errors.push(`(${x},${y}): non-zero surface outside albedo alpha (H16=${h16}, B=${b}, A=${a})`);
                }
            } else {
                opaquePixels++;
                if ((a & 128) === 0 && errors.length < MAX_ERRORS) {
                    errors.push(`(${x},${y}): opaque texel missing valid bit (A=${a})`);
                }
                if (h16 > maxH16) maxH16 = h16;
                const ao = a & 15;
                if (ao < minAo) minAo = ao;
                if (ao > maxAo) maxAo = ao;
                if (a & 64) inkProtectedPixels++;
            }
        }
    }

    return {
        ok: errors.length === 0,
        errors,
        stats: {
            width: w,
            height: h,
            totalPixels: w * h,
            opaquePixels,
            transparentPixels,
            maxH16,
            maxHeightPx: maxH16 / SURFACE_V1_HEIGHT_SCALE,
            minAo: opaquePixels ? minAo : 0,
            maxAo: opaquePixels ? maxAo : 0,
            inkProtectedPixels,
        },
    };
}

// ─── Deterministic Building `surface-v1` + Relief Material Baker ─────────────

const INK_LUMA_THRESHOLD = 0.13; // Matches `bake-surface-channel.mjs` INK_VALUE

// Nominal face unit normals in isometric world coordinates (+X right, +Y south, +Z up).
const FACE_BASE_NORMALS = Object.freeze([
    Object.freeze([0, 0, 1]),                   // 0: up / deck / apron
    Object.freeze([-0.70710678, 0.70710678, 0]), // 1: SW wall (left face)
    Object.freeze([0.70710678, 0.70710678, 0]),  // 2: SE wall (right face)
    Object.freeze([0, 0.4472136, 0.89442719]),   // 3: pitched roof
]);

/**
 * Deterministically bake `surface-v1` RGBA8 + relief-material RGBA8 buffers
 * from existing building `base.png` (`albedo`), `base.occluder.png` (`occluder`),
 * optional `base.material.png` (`material`), and optional tracked photometric
 * stereo relief master (`relief`: `R=gx, G=gy, B=photoAo, A=mask`).
 */
export function bakeBuildingSurfaceV1({ albedo, occluder, material = null, relief = null }) {
    const width = albedo.width;
    const height = albedo.height;
    const albedoData = albedo.data;
    const occData = occluder.data;
    const matData = material?.data || null;
    const relData = relief && relief.width === width && relief.height === height ? relief.data : null;
    const total = width * height;

    const heights = new Float32Array(total);
    const faces = new Int8Array(total).fill(-1);
    const inkMask = new Uint8Array(total);
    const gxBuf = relData ? new Float32Array(total) : null;
    const gyBuf = relData ? new Float32Array(total) : null;
    const faceGxSum = new Float64Array(4);
    const faceGySum = new Float64Array(4);
    const faceRelCount = new Int32Array(4);

    for (let p = 0; p < total; p++) {
        const o = p * 4;
        if (albedoData[o + 3] === 0) continue;
        heights[p] = occData[o]; // True height in sprite px (0..255)
        const face = (occData[o + 2] >> 6) & 3;
        faces[p] = face;
        const maxCh = Math.max(albedoData[o], albedoData[o + 1], albedoData[o + 2]) / 255;
        inkMask[p] = maxCh < INK_LUMA_THRESHOLD ? 1 : 0;
        if (relData && relData[o + 3] >= 128) {
            const gx = (relData[o] / 255) * 2 - 1;
            const gy = (relData[o + 1] / 255) * 2 - 1;
            gxBuf[p] = gx;
            gyBuf[p] = gy;
            if (face >= 0 && face < 4) {
                faceGxSum[face] += gx;
                faceGySum[face] += gy;
                faceRelCount[face]++;
            }
        }
    }
    const faceMeanGx = [0, 1, 2, 3].map((f) => (faceRelCount[f] > 0 ? faceGxSum[f] / faceRelCount[f] : 0));
    const faceMeanGy = [0, 1, 2, 3].map((f) => (faceRelCount[f] > 0 ? faceGySum[f] / faceRelCount[f] : 0));

    const surfaceData = new Uint8ClampedArray(total * 4);
    const reliefMaterialData = new Uint8ClampedArray(total * 4);

    for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
            const p = y * width + x;
            const o = p * 4;
            const alpha = albedoData[o + 3];
            if (alpha === 0) continue;

            const face = faces[p];
            const hC = heights[p];
            const protectInk = inkMask[p] === 1;

            // Local 4-neighbor gradient & Laplacian within opaque coverage.
            const sampleH = (nx, ny) => {
                if (nx < 0 || ny < 0 || nx >= width || ny >= height) return hC;
                const q = ny * width + nx;
                return faces[q] >= 0 ? heights[q] : hC;
            };
            const sampleFace = (nx, ny) => {
                if (nx < 0 || ny < 0 || nx >= width || ny >= height) return face;
                const q = ny * width + nx;
                return faces[q] >= 0 ? faces[q] : face;
            };

            const hL = sampleH(x - 1, y);
            const hR = sampleH(x + 1, y);
            const hU = sampleH(x, y - 1);
            const hD = sampleH(x, y + 1);
            const dhdx = (hR - hL) * 0.5;
            const dhdy = (hD - hU) * 0.5;
            const lap = (hL + hR + hU + hD) * 0.25 - hC;

            const seamNeighbor = (
                sampleFace(x - 1, y) !== face ||
                sampleFace(x + 1, y) !== face ||
                sampleFace(x, y - 1) !== face ||
                sampleFace(x, y + 1) !== face
            );

            // Surface normal derived from authored face class + bounded roof/deck slope,
            // optionally fused with tracked NB3 photometric stereo micro-relief.
            const baseN = FACE_BASE_NORMALS[face] || FACE_BASE_NORMALS[0];
            let nx = baseN[0];
            let ny = baseN[1];
            let nz = baseN[2];
            if (face === 3) {
                const gx = Math.max(-1.5, Math.min(1.5, dhdx * 0.25));
                const gy = Math.max(-1.5, Math.min(1.5, dhdy * 0.25));
                [nx, ny, nz] = normalize3(-gx, 0.45 - gy * 0.35, 0.9);
            } else if (face === 0) {
                const gx = Math.max(-0.5, Math.min(0.5, dhdx * 0.2));
                const gy = Math.max(-0.5, Math.min(0.5, dhdy * 0.2));
                [nx, ny, nz] = normalize3(-gx, -gy, 1);
            }
            const macroN = [nx, ny, nz];
            let photoDiv = 0;
            let photoAo = null;
            if (relData && relData[o + 3] >= 128) {
                // High-pass micro-relief: subtract per-face mean photometric gradient so
                // macro wall/roof orientation in `macroN` is never double-counted or tipped
                // across the oct64 nz=0 equator.
                const pgx = gxBuf[p] - (face >= 0 && face < 4 ? faceMeanGx[face] : 0);
                const pgy = gyBuf[p] - (face >= 0 && face < 4 ? faceMeanGy[face] : 0);
                const strength = face === 0 ? 0.45 : (face === 3 ? 0.62 : 0.78);
                // Give vertical walls a slight upward bias so oct64 ties stay in the upper hemisphere,
                // allowing genuine downward soffits only when high-pass pgy strongly tilts downward.
                const baseZ = (face === 1 || face === 2) ? 0.14 : macroN[2];
                let fx = macroN[0] + pgx * strength;
                let fy = macroN[1] + pgy * strength * 0.42;
                let fz = baseZ - pgy * strength * 0.65;
                if ((face === 1 || face === 2) && pgy < 0.35 && fz < 0.04) fz = 0.04;
                if (face === 3 && fz < 0.45) fz = 0.45;
                [fx, fy, fz] = normalize3(fx, fy, fz);
                // Keep macro architectural planes coherent (never invert a wall face).
                const align = fx * macroN[0] + fy * macroN[1] + fz * macroN[2];
                if (align < 0.50) {
                    [fx, fy, fz] = normalize3(
                        fx * 0.55 + macroN[0] * 0.45,
                        fy * 0.55 + macroN[1] * 0.45,
                        Math.max(face === 3 ? 0.45 : 0.04, fz * 0.55 + baseZ * 0.45),
                    );
                }
                nx = fx;
                ny = fy;
                nz = fz;
                const sampleG = (buf, qx, qy, fallback) => {
                    if (qx < 0 || qy < 0 || qx >= width || qy >= height) return fallback;
                    const q = qy * width + qx;
                    return faces[q] === face && relData[q * 4 + 3] >= 128 ? buf[q] : fallback;
                };
                const dgx = (sampleG(gxBuf, x + 1, y, gxBuf[p]) - sampleG(gxBuf, x - 1, y, gxBuf[p])) * 0.5;
                const dgy = (sampleG(gyBuf, x, y + 1, gyBuf[p]) - sampleG(gyBuf, x, y - 1, gyBuf[p])) * 0.5;
                photoDiv = dgx + dgy;
                photoAo = relData[o + 2] / 255;
            }
            const normalId = encodeOctNormalId(nx, ny, nz);

            // Curvature class: 0 flat, 1 convex, 2 concave, 3 crease.
            let curvature = CURVATURE_CLASS.flat;
            if (seamNeighbor && (lap > 1.5 || protectInk || photoDiv < -0.35)) curvature = CURVATURE_CLASS.crease;
            else if (lap > 1.5 || photoDiv < -0.4) curvature = CURVATURE_CLASS.concave;
            else if (lap < -1.5 || photoDiv > 0.4) curvature = CURVATURE_CLASS.convex;

            // Deterministic local horizon AO (0 unoccluded .. 15 darkest), fused with
            // photometric multi-light crevice AO when a relief master is present.
            let occluders = 0;
            let samples = 0;
            for (let dy = -2; dy <= 2; dy++) {
                for (let dx = -2; dx <= 2; dx++) {
                    if (dx === 0 && dy === 0) continue;
                    const qx = x + dx;
                    const qy = y + dy;
                    if (qx < 0 || qy < 0 || qx >= width || qy >= height) continue;
                    const q = qy * width + qx;
                    if (faces[q] < 0) continue;
                    samples++;
                    const delta = heights[q] - hC;
                    if (delta > 1.5) occluders += Math.min(1, delta / 12);
                }
            }
            let geomAo = samples > 0 ? occluders / samples : 0;
            if (seamNeighbor) geomAo += 0.2;
            if (hC <= 4) geomAo += 0.18;
            if (protectInk) geomAo += 0.12;
            geomAo = Math.min(1, geomAo);
            const aoNorm = photoAo !== null
                ? Math.min(1, 0.58 * photoAo + 0.42 * geomAo + (seamNeighbor ? 0.08 : 0) + (hC <= 4 ? 0.10 : 0))
                : geomAo;
            const ao = Math.max(0, Math.min(15, Math.round(aoNorm * 15)));

            const packed = packSurfaceV1Texel({
                heightPx: hC,
                normalId,
                valid: true,
                protectInk,
                curvature,
                ao,
            });
            surfaceData[o] = packed.r;
            surfaceData[o + 1] = packed.g;
            surfaceData[o + 2] = packed.b;
            surfaceData[o + 3] = packed.a;

            // Relief material G/B channels (preserving material class R and alpha A).
            const decodedN = OCT_64_NORMALS[normalId];
            const slopeDeg = Math.acos(Math.max(0, Math.min(1, Math.abs(decodedN[2])))) * (180 / Math.PI);
            const slopeStep = Math.max(0, Math.min(15, Math.round(slopeDeg / RELIEF_SLOPE_STEP_DEG)));
            const reliefGB = packReliefMaterialGB({ normalId, ao, slope: slopeStep });
            reliefMaterialData[o] = matData ? matData[o] : 0;
            reliefMaterialData[o + 1] = reliefGB.g;
            reliefMaterialData[o + 2] = reliefGB.b;
            reliefMaterialData[o + 3] = alpha;
        }
    }

    const validation = validateSurfaceV1Buffer(surfaceData, albedoData, width, height);
    return {
        width,
        height,
        surfaceData,
        reliefMaterialData,
        validation,
    };
}

// ─── CLI Driver ──────────────────────────────────────────────────────────────

function printHelp() {
    console.log([
        'Usage: node scripts/sprites/bake-depth-channels.mjs [options]',
        '',
        'Bakes WebGPU surface-v1 RGBA8 (16-bit height + oct64 normal + curvature/AO)',
        'from a building\'s base.png, base.occluder.png, and base.material.png.',
        '',
        'Options:',
        '  --help, -h           Show this help message',
        '  --id=<buildingId>    Building ID (e.g. building.forge or forge); default all',
        '  --check              Bake in memory, validate surface-v1 contract, and compare',
        '                       against disk. Declared surface files must exist. No writes.',
        '  --out=<dir>          Write baked PNGs to <dir> instead of assets/sprites',
    ].join('\n'));
}

async function runCli(argv = process.argv.slice(2)) {
    if (argv.includes('--help') || argv.includes('-h')) {
        printHelp();
        return 0;
    }

    const checkOnly = argv.includes('--check');
    const idArg = argv.find((arg) => arg.startsWith('--id='));
    const requestedId = idArg ? idArg.slice('--id='.length).trim() : null;
    const outArg = argv.find((arg) => arg.startsWith('--out='));
    const outDir = outArg ? outArg.slice('--out='.length).trim() : null;

    const { collectSpriteEntries, loadSpriteManifest, spritesRoot } = await import('./manifest-utils.mjs');

    const manifest = loadSpriteManifest();
    const buildings = collectSpriteEntries(manifest, ['buildings']);
    const standingTargets = requestedId
        ? PHOTOMETRIC_STANDING_TARGETS.filter((t) => t.id === requestedId)
        : PHOTOMETRIC_STANDING_TARGETS.filter((t) => existsSync(join(DEFAULT_PHOTOMETRIC_DIR, `${t.id}.relief.png`)));
    const normalizedFilter = requestedId
        ? (requestedId.startsWith('building.') ? requestedId : `building.${requestedId}`)
        : null;
    const targets = normalizedFilter
        ? buildings.filter((entry) => entry.id === normalizedFilter)
        : buildings;

    if (!targets.length && !standingTargets.length) {
        console.error(`[depth] no building or standing target matched --id=${requestedId}`);
        return 1;
    }

    let failures = 0;
    for (const entry of targets) {
        const dir = join(spritesRoot, 'buildings', entry.id);
        const albedoPath = join(dir, 'base.png');
        const occPath = join(dir, 'base.occluder.png');
        const matPath = join(dir, 'base.material.png');
        if (!existsSync(albedoPath) || !existsSync(occPath)) {
            console.error(`[depth] MISSING inputs for ${entry.id}`);
            failures++;
            continue;
        }
        const albedo = readPng(albedoPath);
        const occluder = readPng(occPath);
        const material = existsSync(matPath) ? readPng(matPath) : null;
        const reliefPath = join(DEFAULT_PHOTOMETRIC_DIR, `${entry.id}.relief.png`);
        const relief = existsSync(reliefPath) ? readPng(reliefPath) : null;

        const baked = bakeBuildingSurfaceV1({ albedo, occluder, material, relief });
        if (!baked.validation.ok) {
            console.error(`[depth] INVALID ${entry.id}: ${baked.validation.errors.join('; ')}`);
            failures++;
            continue;
        }

        const raster = { width: baked.width, height: baked.height, data: baked.surfaceData };

        const diskSurfacePath = join(dir, 'base.surface.png');
        if (checkOnly) {
            if (existsSync(diskSurfacePath)) {
                const previous = readPng(diskSurfacePath);
                if (!samePixels(previous, raster)) {
                    console.error(`[depth] STALE ${entry.id}: base.surface.png differs from deterministic bake`);
                    failures++;
                    continue;
                }
                console.log(`[depth] OK ${entry.id}: matches on-disk base.surface.png (${baked.width}x${baked.height}, opaque=${baked.validation.stats.opaquePixels})`);
            } else if (entry?.surfaceSidecar === true) {
                console.error(`[depth] MISSING declared surface for ${entry.id}: ${diskSurfacePath}`);
                failures++;
            } else {
                console.log(`[depth] OK ${entry.id}: validated in memory (${baked.width}x${baked.height}, opaque=${baked.validation.stats.opaquePixels}, maxH=${baked.validation.stats.maxHeightPx}px, on-disk=absent)`);
            }
            continue;
        }

        const targetPath = outDir ? join(outDir, `${entry.id}.surface.png`) : diskSurfacePath;
        if (outDir) mkdirSync(outDir, { recursive: true });
        const bytes = encodePng(raster, { colorType: 6 });
        writeFileSync(targetPath, bytes);
        console.log(`[depth] WROTE ${targetPath} (${bytes.length} bytes)`);
    }

    if (standingTargets.length) {
        const { bakeStandingSurfaceV1 } = await import('./bake-photometric-surface.mjs');
        const entriesById = new Map(collectSpriteEntries(manifest).map((entry) => [entry.id, entry]));
        for (const item of standingTargets) {
            const albedoPath = join(spritesRoot, item.relPath);
            const reliefPath = join(DEFAULT_PHOTOMETRIC_DIR, `${item.id}.relief.png`);
            if (!existsSync(albedoPath) || !existsSync(reliefPath)) {
                console.error(`[depth] MISSING standing inputs for ${item.id}`);
                failures++;
                continue;
            }
            const entry = entriesById.get(item.id) || null;
            const albedo = readPng(albedoPath);
            const relief = readPng(reliefPath);
            const occPath = albedoPath.replace(/\.png$/, '.occluder.png');
            const occluder = entry?.surfaceCode && existsSync(occPath) ? readPng(occPath) : null;
            const anchorY = Array.isArray(entry?.anchor) && Number.isFinite(entry.anchor[1]) ? entry.anchor[1] : null;
            let footY = null;
            if (!occluder && anchorY !== null) {
                let botY = albedo.height - 1;
                for (let y = albedo.height - 1; y >= 0; y--) {
                    let hit = false;
                    for (let x = 0; x < albedo.width; x++) {
                        if (albedo.data[(y * albedo.width + x) * 4 + 3] >= 128) { hit = true; break; }
                    }
                    if (hit) { botY = y; break; }
                }
                footY = Math.min(botY, anchorY);
            }
            const baked = bakeStandingSurfaceV1({ albedo, relief, occluder, footY });
            if (!baked.validation.ok) {
                console.error(`[depth] INVALID standing ${item.id}: ${baked.validation.errors.join('; ')}`);
                failures++;
                continue;
            }
            const raster = { width: baked.width, height: baked.height, data: baked.surfaceData };
            const diskSurfacePath = albedoPath.replace(/\.png$/, '.surface.png');
            if (checkOnly) {
                if (existsSync(diskSurfacePath)) {
                    const previous = readPng(diskSurfacePath);
                    if (!samePixels(previous, raster)) {
                        console.error(`[depth] STALE ${item.id}: .surface.png differs from deterministic bake`);
                        failures++;
                        continue;
                    }
                    console.log(`[depth] OK ${item.id}: matches on-disk .surface.png (${baked.width}x${baked.height}, opaque=${baked.validation.stats.opaquePixels})`);
                } else if (entry?.surfaceSidecar === true) {
                    console.error(`[depth] MISSING declared surface for ${item.id}: ${diskSurfacePath}`);
                    failures++;
                } else {
                    console.log(`[depth] OK ${item.id}: validated in memory (${baked.width}x${baked.height}, opaque=${baked.validation.stats.opaquePixels}, on-disk=absent)`);
                }
                continue;
            }
            const targetPath = outDir ? join(outDir, `${item.id}.surface.png`) : diskSurfacePath;
            if (outDir) mkdirSync(outDir, { recursive: true });
            const bytes = encodePng(raster, { colorType: 6 });
            writeFileSync(targetPath, bytes);
            console.log(`[depth] WROTE ${targetPath} (${bytes.length} bytes)`);
        }
    }

    return failures ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    runCli().then((code) => process.exit(code));
}
