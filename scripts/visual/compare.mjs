#!/usr/bin/env node
// Wave 0.4 — Pure-Node Visual QA Comparator & CI Gate (`npm run visual:gate`)
// (Spec 03 §3.3 — 100% pure Node, ZERO browser, runs in < 5 s)
//
// Computes:
//   - Per-pixel OKLab ΔE (scaled by 100 so 2.3 = 1 JND, matching Spec 03 §3.3)
//     with per-region histograms (`meanDeltaE`, `p95DeltaE`, `p999DeltaE`,
//     `maxDeltaE`, `shareOverJnd`)
//   - Region-weighted windowed luma SSIM
//   - Record-ID pixel attribution bucketing (`parityAttribution`)
//   - Golden-free structural & telemetry budget assertions
//   - Structured `verdict.json` matching Spec 03 §3.3 schema
//
// Usage:
//   node scripts/visual/compare.mjs --gate [--golden-dir <dir>] [--candidate-dir <dir>] [--json]
//   node scripts/visual/compare.mjs --base <png> --head <png> [--meta <json>] [--attribution <bin[.gz]>] [--out <verdict.json>]

import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { PNG } from 'pngjs';
import { collectSpriteEntries, loadSpriteManifest } from '../sprites/manifest-utils.mjs';
import {
    REGION_CLASS_NAMES,
    bucketAttributionDiffs,
    decodeAttributionBuffer,
    decodeAttributionWord,
} from './attribution.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
export const DEFAULT_GOLDEN_DIR = path.join(ROOT, 'claudeville', 'visual', 'golden');
export const REQUIRED_GOLDEN_CASES = Object.freeze([
    'readme-night-1920x1080-webgpu',
    'readme-noon-1920x1080-webgpu',
    'readme-night-1920x1080-webgpu-frontier',
    'readme-showcase-h15-snow-z1-1920x1080-webgpu-frontier',
    'dense-100-noon-1920x1080-webgpu-frontier',
    'harbor-blue-1920x1080-webgpu-frontier',
]);

export const SPRITE_ID_RE = /\b(?:agent|equipment|overlay|building|prop|veg|terrain|bridge|dock|atmosphere|fauna|lut)\.[\w.-]+/g;

export function extractManifestSpriteIds(value) {
    const matches = JSON.stringify(value ?? {}).match(SPRITE_ID_RE);
    if (!matches) return [];
    const seen = new Set();
    for (const id of matches) {
        if (id.startsWith('bridge.rail.')) continue;
        seen.add(id);
    }
    return [...seen].sort();
}

export function projectGoldenMeta(meta) {
    const telemetryBudgets = extractTelemetryBudgets(meta);
    const activeProfileKeys =
        meta?.telemetry?.cacheStats?.agentSprites?.activeProfileKeys
        ?? meta?.telemetry?.canvasBudget?.cacheStats?.agentSprites?.activeProfileKeys
        ?? null;
    const spriteIds = extractManifestSpriteIds(meta);
    const compactTelemetry = {};
    if (Array.isArray(activeProfileKeys)) {
        compactTelemetry.cacheStats = {
            agentSprites: { activeProfileKeys: [...activeProfileKeys] },
        };
    }
    if (meta?.telemetry?.gpuTimerSupported !== undefined) {
        compactTelemetry.gpuTimerSupported = meta.telemetry.gpuTimerSupported;
    }
    if (meta?.telemetry?.gpuPassTimestampsMs !== undefined) {
        compactTelemetry.gpuPassTimestampsMs = meta.telemetry.gpuPassTimestampsMs;
    }
    const out = {};
    const keepKeys = [
        'schemaVersion', 'structural', 'caseId', 'capturedAt', 'scenario', 'hour',
        'weather', 'zoom', 'date', 'timezone', 'season', 'backend', 'profile',
        'cvProfile', 'worldBackendReason', 'gradeKey', 'afterglow', 'rimStrength',
        'solar', 'weatherProfile', 'snow', 'backing', 'dpr', 'adapter', 'cameraPose',
        'frontier', 'substrateRevision', 'determinism', 'fence', 'attributionFormat',
        'recordsCount', 'marksCount',
    ];
    for (const key of keepKeys) {
        if (Object.hasOwn(meta, key)) out[key] = meta[key];
    }
    out.spriteIds = spriteIds;
    out.telemetryBudgets = telemetryBudgets;
    out.telemetry = compactTelemetry;
    if (Object.hasOwn(meta, 'pageErrors')) out.pageErrors = meta.pageErrors;
    return out;
}

// Records use colon-separated render IDs. Nested cache keys also carry sprite
// IDs, followed by pipe-separated equipment, model and palette fields.
function manifestIds() {
    return new Set(collectSpriteEntries(loadSpriteManifest()).map(entry => entry.id));
}

export function metadataFailures(meta, ids = manifestIds()) {
    const failures = [];
    if (meta?.schemaVersion === 2) {
        if (!Array.isArray(meta.pageErrors)) failures.push('pageErrors must be an array');
        if (!meta.telemetry || typeof meta.telemetry !== 'object' || Array.isArray(meta.telemetry)) {
            failures.push('telemetry must be an object');
        }
        const keys = meta.telemetry?.cacheStats?.agentSprites?.activeProfileKeys;
        if (meta.structural?.bodies > 0 && (!Array.isArray(keys) || !keys.length
            || keys.some(key => typeof key !== 'string' || !key.trim()))) {
            failures.push('telemetry.cacheStats.agentSprites.activeProfileKeys must contain non-empty profile keys for visible bodies');
        }
    }
    if (meta?.pageErrors?.length) failures.push(`pageErrors: ${JSON.stringify(meta.pageErrors)}`);
    const references = JSON.stringify(meta ?? {}).match(SPRITE_ID_RE);
    for (const id of new Set(references)) {
        // BridgeParapet and TerrainSceneBuild generate one record per span.
        if (id.startsWith('bridge.rail.')) continue;
        if (!ids.has(id)) failures.push(`unknown manifest sprite ID ${id}`);
    }
    return failures;
}

// 100 * OKLab Euclidean distance: 2.3 corresponds to 1 perceptual JND (Spec 03 §3.3).
export const OKLAB_JND_SCALE = 100;
export const JND_DELTA_E = 2.3;

export const DEFAULT_THRESHOLDS = Object.freeze({
    maxP999DeltaE: 3.0,
    maxShareOverJnd: 0.005,
    minSsim: 0.98,
    maxUnclassifiedNonRimOver1: 10,
    maxLabelCollisionPairs: 0,
    maxBodyOverlapPairs: 0,
    maxHiddenHeads: 0,
    maxGreenFillShare: 0.50,
});

// Calibrated honest telemetry caps (Astra P0-1):
// Pre-existing `cpuDecodedEstimateBytes` (~639 MB AssetManager decoded bitmaps)
// is rolled into `canvasBudget.resources.totalBytes` (`unifiedBytes`), so
// `unifiedBytes` is recorded honestly without a hard cap unless explicitly
// overridden, while `derivedCpuBytes`, `gpuOwnedBytes`,
// `gpuEquippedMaxComposeMs`, and `pathLookupAvgMs` are strictly enforced.
export const DEFAULT_TELEMETRY_CAPS = Object.freeze({
    derivedCpuCap: 100_663_296,      // 96 MiB
    gpuOwnedCap: 167_772_160,        // 160 MiB
    desktopWebGpuCap: 268_435_456,   // 256 MiB
    cachedSourceCap: 167_772_160,    // 160 MiB legacy/non-desktop cap (scales to 256 MiB on desktop WebGPU)
    gpuEquippedCapMs: 16,
    pathLookupCapMs: 0.15,           // cold boot cap (0.10 ms warm)
    pathLookupWarmCapMs: 0.10,
});

// ------------------------------------------------------------------ OKLab

const SRGB_TO_LINEAR = new Float64Array(256);
for (let i = 0; i < 256; i++) {
    const c = i / 255;
    SRGB_TO_LINEAR[i] = c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
}

export function rgbToOklab(r, g, b) {
    const lr = SRGB_TO_LINEAR[r];
    const lg = SRGB_TO_LINEAR[g];
    const lb = SRGB_TO_LINEAR[b];
    const l = Math.cbrt(0.4122214708 * lr + 0.5363325363 * lg + 0.0514459929 * lb);
    const m = Math.cbrt(0.2119034982 * lr + 0.6806995451 * lg + 0.1073969566 * lb);
    const s = Math.cbrt(0.0883024619 * lr + 0.2817188376 * lg + 0.6299787005 * lb);
    return [
        0.2104542553 * l + 0.7936177850 * m - 0.0040720468 * s,
        1.9779984951 * l - 2.4285922050 * m + 0.4505937099 * s,
        0.0259040371 * l + 0.7827717662 * m - 0.8086757660 * s,
    ];
}

export function oklabDeltaEJnd(r1, g1, b1, r2, g2, b2) {
    if (r1 === r2 && g1 === g2 && b1 === b2) return 0;
    const a = rgbToOklab(r1, g1, b1);
    const b = rgbToOklab(r2, g2, b2);
    return Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]) * OKLAB_JND_SCALE;
}

// ------------------------------------------------------------------- SSIM

const SSIM_C1 = (0.01 * 255) ** 2;
const SSIM_C2 = (0.03 * 255) ** 2;

function ssimFromStats(n, sumA, sumB, sumA2, sumB2, sumAB) {
    if (n <= 0) return 1;
    const muA = sumA / n;
    const muB = sumB / n;
    const varA = Math.max(0, sumA2 / n - muA * muA);
    const varB = Math.max(0, sumB2 / n - muB * muB);
    const cov = sumAB / n - muA * muB;
    const num = (2 * muA * muB + SSIM_C1) * (2 * cov + SSIM_C2);
    const den = (muA * muA + muB * muB + SSIM_C1) * (varA + varB + SSIM_C2);
    return den > 0 ? Math.max(-1, Math.min(1, num / den)) : 1;
}

/**
 * Compute windowed 8x8 luma SSIM globally or over pixels matching a mask.
 * Falls back to full-region SSIM when a region has no dense 8x8 windows.
 */
export function computeLumaSsim(lumaA, lumaB, width, height, regionMask = null, targetValue = 1) {
    const win = 8;
    const step = width >= 64 && height >= 64 ? 4 : 2;
    let ssimSum = 0;
    let weightSum = 0;

    if (width >= win && height >= win) {
        for (let y = 0; y <= height - win; y += step) {
            for (let x = 0; x <= width - win; x += step) {
                let n = 0;
                let sA = 0;
                let sB = 0;
                let sA2 = 0;
                let sB2 = 0;
                let sAB = 0;
                for (let dy = 0; dy < win; dy++) {
                    const row = (y + dy) * width + x;
                    for (let dx = 0; dx < win; dx++) {
                        const p = row + dx;
                        if (regionMask && regionMask[p] !== targetValue) continue;
                        const a = lumaA[p];
                        const b = lumaB[p];
                        n++;
                        sA += a;
                        sB += b;
                        sA2 += a * a;
                        sB2 += b * b;
                        sAB += a * b;
                    }
                }
                if (n >= 8) {
                    ssimSum += ssimFromStats(n, sA, sB, sA2, sB2, sAB) * n;
                    weightSum += n;
                }
            }
        }
    }

    if (weightSum > 0) return ssimSum / weightSum;

    // Fallback for tiny images or thin 1px regions: aggregate region SSIM.
    let n = 0;
    let sA = 0;
    let sB = 0;
    let sA2 = 0;
    let sB2 = 0;
    let sAB = 0;
    for (let p = 0; p < lumaA.length; p++) {
        if (regionMask && regionMask[p] !== targetValue) continue;
        const a = lumaA[p];
        const b = lumaB[p];
        n++;
        sA += a;
        sB += b;
        sA2 += a * a;
        sB2 += b * b;
        sAB += a * b;
    }
    return ssimFromStats(n, sA, sB, sA2, sB2, sAB);
}

// ------------------------------------------------------------ histogramming

// High-resolution fixed histogram in 0.1 ΔE bins from 0.0 to 100.0 (1001 bins)
// so p95 / p99.9 run in O(1) memory without sorting millions of floats.
const DE_HIST_SCALE = 10;
const DE_HIST_BINS = 1001;

function newRegionAccumulator() {
    return {
        pixels: 0,
        sumDeltaE: 0,
        maxDeltaE: 0,
        overJnd: 0,
        hist: new Uint32Array(DE_HIST_BINS),
    };
}

function histQuantile(hist, total, q) {
    if (total <= 0) return 0;
    const target = Math.ceil(total * q);
    let acc = 0;
    for (let i = 0; i < hist.length; i++) {
        acc += hist[i];
        if (acc >= target) return i / DE_HIST_SCALE;
    }
    return (hist.length - 1) / DE_HIST_SCALE;
}

function round(value, digits = 4) {
    return Number.isFinite(value) ? Number(value.toFixed(digits)) : 0;
}

/**
 * Compare two RGBA8 PNG-like objects `{ width, height, data }` in pure Node.
 * Returns per-region OKLab ΔE stats, region-weighted luma SSIM, and optional
 * attribution buckets.
 */
export function comparePngBuffers(refPng, candPng, {
    attribution = null,
    attributionFormat = 'auto',
    records = [],
    rimMask = null,
    jndThreshold = JND_DELTA_E,
} = {}) {
    if (refPng.width !== candPng.width || refPng.height !== candPng.height) {
        throw new Error(`Dimension mismatch: ref ${refPng.width}x${refPng.height} != cand ${candPng.width}x${candPng.height}`);
    }
    const { width, height } = refPng;
    const count = width * height;
    const refData = refPng.data;
    const candData = candPng.data;

    const attrWords = attribution
        ? decodeAttributionBuffer(attribution, width, height, attributionFormat)
        : null;

    const lumaA = new Float32Array(count);
    const lumaB = new Float32Array(count);
    const pixelD = new Uint8Array(count);
    const regionIds = attrWords ? new Uint8Array(count) : null;
    const accumulators = new Map();
    const labCache = new Map();

    const getLab = (r, g, b) => {
        const key = (r << 16) | (g << 8) | b;
        let hit = labCache.get(key);
        if (!hit) {
            hit = rgbToOklab(r, g, b);
            if (labCache.size < 65536) labCache.set(key, hit);
        }
        return hit;
    };

    const getAcc = (name) => {
        let acc = accumulators.get(name);
        if (!acc) {
            acc = newRegionAccumulator();
            accumulators.set(name, acc);
        }
        return acc;
    };

    const presentRegionCodes = new Set();

    for (let p = 0, i = 0; p < count; p++, i += 4) {
        const r1 = refData[i];
        const g1 = refData[i + 1];
        const b1 = refData[i + 2];
        const a1 = refData[i + 3];
        const r2 = candData[i];
        const g2 = candData[i + 1];
        const b2 = candData[i + 2];
        const a2 = candData[i + 3];

        lumaA[p] = 0.2126 * r1 + 0.7152 * g1 + 0.0722 * b1;
        lumaB[p] = 0.2126 * r2 + 0.7152 * g2 + 0.0722 * b2;

        const d = Math.max(
            Math.abs(r1 - r2),
            Math.abs(g1 - g2),
            Math.abs(b1 - b2),
            Math.abs(a1 - a2),
        );
        pixelD[p] = d;

        let de = 0;
        if (r1 !== r2 || g1 !== g2 || b1 !== b2) {
            const la = getLab(r1, g1, b1);
            const lb = getLab(r2, g2, b2);
            de = Math.hypot(la[0] - lb[0], la[1] - lb[1], la[2] - lb[2]) * OKLAB_JND_SCALE;
        }

        let regionName = 'all';
        if (attrWords) {
            const code = decodeAttributionWord(attrWords[p]).regionClass;
            regionIds[p] = code;
            presentRegionCodes.add(code);
            regionName = REGION_CLASS_NAMES[code] || `region${code}`;
        }

        const acc = getAcc(regionName);
        acc.pixels++;
        acc.sumDeltaE += de;
        if (de > acc.maxDeltaE) acc.maxDeltaE = de;
        if (de > jndThreshold) acc.overJnd++;
        const bin = Math.min(DE_HIST_BINS - 1, Math.floor(de * DE_HIST_SCALE));
        acc.hist[bin]++;
    }

    const perceptualByRegion = {};
    if (attrWords) {
        for (const code of [...presentRegionCodes].sort((a, b) => a - b)) {
            const name = REGION_CLASS_NAMES[code] || `region${code}`;
            const acc = accumulators.get(name);
            const ssim = computeLumaSsim(lumaA, lumaB, width, height, regionIds, code);
            perceptualByRegion[name] = {
                pixels: acc.pixels,
                meanDeltaE: round(acc.sumDeltaE / Math.max(1, acc.pixels), 4),
                p95DeltaE: round(histQuantile(acc.hist, acc.pixels, 0.95), 3),
                p999DeltaE: round(histQuantile(acc.hist, acc.pixels, 0.999), 3),
                maxDeltaE: round(acc.maxDeltaE, 3),
                shareOverJnd: round(acc.overJnd / Math.max(1, acc.pixels), 6),
                ssim: round(ssim, 6),
            };
        }
    } else {
        const acc = accumulators.get('all') || newRegionAccumulator();
        const ssim = computeLumaSsim(lumaA, lumaB, width, height);
        perceptualByRegion.all = {
            pixels: acc.pixels,
            meanDeltaE: round(acc.sumDeltaE / Math.max(1, acc.pixels), 4),
            p95DeltaE: round(histQuantile(acc.hist, acc.pixels, 0.95), 3),
            p999DeltaE: round(histQuantile(acc.hist, acc.pixels, 0.999), 3),
            maxDeltaE: round(acc.maxDeltaE, 3),
            shareOverJnd: round(acc.overJnd / Math.max(1, acc.pixels), 6),
            ssim: round(ssim, 6),
        };
    }

    // Region-weighted luma SSIM across all pixels
    let weightedSsimNum = 0;
    let weightedSsimDen = 0;
    for (const r of Object.values(perceptualByRegion)) {
        weightedSsimNum += r.ssim * r.pixels;
        weightedSsimDen += r.pixels;
    }
    const weightedSsim = weightedSsimDen > 0 ? round(weightedSsimNum / weightedSsimDen, 6) : 1;

    const parityAttribution = bucketAttributionDiffs({
        pixelD,
        attribution: attrWords,
        attributionFormat: 'r32uint',
        records,
        rimMask,
        width,
        height,
    });

    return {
        width,
        height,
        pixels: count,
        weightedSsim,
        perceptualByRegion,
        parityAttribution: {
            over1Total: parityAttribution.over1Total,
            rimOver1: parityAttribution.rimOver1,
            explainedNonRimOver1: parityAttribution.explainedNonRimOver1,
            unclassifiedNonRimOver1: parityAttribution.unclassifiedNonRimOver1,
            byTag: parityAttribution.byTag,
        },
    };
}

// Schema 1 predates geometry observation. Its optional counters still gate
// when present. Schema 2 requires the sample sizes and the intentional counts
// as well, so a lost observer cannot turn a missing measurement into a pass.
export function structuralFailures({ schemaVersion, structural }, thresholds = DEFAULT_THRESHOLDS) {
    const failures = [];
    if (![1, 2].includes(schemaVersion)) failures.push('meta.schemaVersion must be 1 or 2');
    if (schemaVersion === 2) {
        for (const key of ['labels', 'bodies', 'criticalBodies', 'labelCollisionPairs', 'bodyOverlapPairs',
            'hiddenHeads', 'intentional.depthOverlapPairs', 'intentional.xrayHeads']) {
            const value = key.split('.').reduce((obj, field) => obj?.[field], structural);
            if (!Number.isSafeInteger(value) || value < 0) {
                failures.push(`structural.${key} missing or invalid (expected a non-negative integer)`);
            }
        }
        if (structural?.criticalBodies > structural?.bodies || structural?.hiddenHeads > structural?.criticalBodies) {
            failures.push('structural counts must satisfy hiddenHeads <= criticalBodies <= bodies');
        }
    }
    for (const [key, limit] of [['labelCollisionPairs', 'maxLabelCollisionPairs'],
        ['bodyOverlapPairs', 'maxBodyOverlapPairs'], ['hiddenHeads', 'maxHiddenHeads']]) {
        const cap = thresholds[limit] ?? DEFAULT_THRESHOLDS[limit];
        if (Number.isFinite(structural?.[key]) && structural[key] > cap) {
            failures.push(`structural.${key} ${structural[key]} > ${cap}`);
        }
    }
    return failures;
}

/**
 * Build a Spec 03 §3.3 `verdict.json` object and evaluate every CI gate rule.
 */
export function evaluateVerdict({
    caseId = 'unknown',
    schemaVersion = 1,
    backend = 'unknown',
    profile = null,
    adapter = { vendor: null, architecture: null, fallback: false },
    determinism = { selfStableBytes: true, ladderLevel: 0, nondeterministicMasks: [] },
    fence = undefined,
    requireFenceMetadata = false,
    perceptualByRegion = {},
    parityAttribution = {
        over1Total: 0,
        rimOver1: 0,
        explainedNonRimOver1: 0,
        unclassifiedNonRimOver1: 0,
        byTag: {},
    },
    structural = {},
    telemetryBudgets = {},
    thresholds = DEFAULT_THRESHOLDS,
    extraFailures = [],
} = {}) {
    const failures = [...(Array.isArray(extraFailures) ? extraFailures : [])];

    if (!determinism || determinism.selfStableBytes !== true) {
        failures.push('determinism.selfStableBytes is not true');
    }
    if (determinism?.ladderLevel !== 0) {
        failures.push(`determinism.ladderLevel ${determinism?.ladderLevel} !== 0`);
    }
    if (!Array.isArray(determinism?.nondeterministicMasks)) {
        failures.push('determinism.nondeterministicMasks must be an array');
    }
    if (!adapter || adapter.fallback !== false) {
        failures.push(
            adapter?.fallback === true
                ? 'adapter.fallback === true (software adapter forbidden)'
                : 'adapter.fallback must be explicitly false',
        );
    }

    const greenFillShare = Number.isFinite(fence?.greenFillShare)
        ? fence.greenFillShare
        : (Number.isFinite(structural?.greenFillShare) ? structural.greenFillShare : null);
    const maxGreenFillShare = thresholds.maxGreenFillShare ?? DEFAULT_THRESHOLDS.maxGreenFillShare;
    if (requireFenceMetadata && greenFillShare === null) {
        failures.push('fence.greenFillShare missing from capture metadata');
    } else if (greenFillShare !== null && greenFillShare > maxGreenFillShare) {
        failures.push(`fence.greenFillShare ${greenFillShare} > ${maxGreenFillShare}`);
    }

    for (const [region, metrics] of Object.entries(perceptualByRegion || {})) {
        if (metrics.p999DeltaE > thresholds.maxP999DeltaE) {
            failures.push(`perceptualByRegion.${region}.p999DeltaE ${metrics.p999DeltaE} > ${thresholds.maxP999DeltaE}`);
        }
        if (metrics.shareOverJnd > thresholds.maxShareOverJnd) {
            failures.push(`perceptualByRegion.${region}.shareOverJnd ${metrics.shareOverJnd} > ${thresholds.maxShareOverJnd}`);
        }
        if (Number.isFinite(metrics.ssim) && metrics.ssim < thresholds.minSsim) {
            failures.push(`perceptualByRegion.${region}.ssim ${metrics.ssim} < ${thresholds.minSsim}`);
        }
    }

    if ((parityAttribution?.unclassifiedNonRimOver1 ?? 0) > thresholds.maxUnclassifiedNonRimOver1) {
        failures.push(`parityAttribution.unclassifiedNonRimOver1 ${parityAttribution.unclassifiedNonRimOver1} > ${thresholds.maxUnclassifiedNonRimOver1}`);
    }

    failures.push(...structuralFailures({ schemaVersion, structural }, thresholds));

    // Enforce derived CPU, GPU-owned bytes, equipped compose latency, and path
    // lookup latency strictly; `unifiedBytes` is recorded honestly and enforced
    // only when an explicit `unifiedCap` is supplied.
    const budgetPairs = [
        ['derivedCpuBytes', 'derivedCpuCap', DEFAULT_TELEMETRY_CAPS.derivedCpuCap],
        ['gpuOwnedBytes', 'gpuOwnedCap', gpuOwnedCapFor(backend, profile, adapter)],
        ['cachedSourceBytes', 'cachedSourceCap', cachedSourceCapFor(backend, profile, adapter)],
        ['gpuEquippedMaxComposeMs', 'gpuEquippedCapMs', DEFAULT_TELEMETRY_CAPS.gpuEquippedCapMs],
        ['pathLookupAvgMs', 'pathLookupCapMs', DEFAULT_TELEMETRY_CAPS.pathLookupCapMs],
        ['unifiedBytes', 'unifiedCap', null],
    ];
    for (const [metricKey, capKey, defaultCap] of budgetPairs) {
        const value = telemetryBudgets?.[metricKey];
        if (!Number.isFinite(value)) continue;
        const cap = Number.isFinite(telemetryBudgets?.[capKey]) ? telemetryBudgets[capKey] : defaultCap;
        if (!Number.isFinite(cap)) continue;
        if (value > cap) {
            failures.push(`telemetryBudgets.${metricKey} ${value} > ${cap}`);
        }
    }

    return {
        schemaVersion: 1,
        caseId,
        backend,
        adapter,
        determinism,
        ...(fence !== undefined ? { fence } : {}),
        perceptualByRegion,
        parityAttribution,
        structural,
        telemetryBudgets,
        failures,
        verdict: failures.length === 0 ? 'pass' : 'fail',
    };
}

function readPngFile(filePath) {
    return PNG.sync.read(readFileSync(filePath));
}

function readAttributionFile(filePath, maxOutputLength) {
    const bytes = readFileSync(filePath);
    if (!filePath.endsWith('.gz')) return bytes;
    try {
        return gunzipSync(bytes, { maxOutputLength });
    } catch (error) {
        throw new Error(`${filePath}: ${error.message}`, { cause: error });
    }
}

function firstFinite(...values) {
    for (const v of values) {
        if (Number.isFinite(v)) return v;
    }
    return null;
}

function gpuOwnedCapFor(backend, profile, adapter) {
    return backend === 'webgpu' && profile !== 'mobile' && !adapter?.fallback && !adapter?.isFallbackAdapter
        ? DEFAULT_TELEMETRY_CAPS.desktopWebGpuCap
        : DEFAULT_TELEMETRY_CAPS.gpuOwnedCap;
}

function cachedSourceCapFor(backend, profile, adapter) {
    return backend === 'webgpu' && profile !== 'mobile' && !adapter?.fallback && !adapter?.isFallbackAdapter
        ? DEFAULT_TELEMETRY_CAPS.desktopWebGpuCap
        : DEFAULT_TELEMETRY_CAPS.cachedSourceCap;
}

export function extractTelemetryBudgets(meta) {
    const telemetry = meta?.telemetry || {};
    const budget = telemetry.canvasBudget || {};
    const leaves = budget.resources?.ownershipLeaves || budget.ownershipLeaves || {};
    const agentSprites = telemetry.cacheStats?.agentSprites || budget.cacheStats?.agentSprites || {};
    const gpuDiag = telemetry.gpuDiag || budget.gpu || {};
    const pathDiag = telemetry.pathDiag || {};
    const out = {};

    const derivedCpuBytes = firstFinite(
        agentSprites.cpuDerivedEstimateBytes,
        leaves.cpuDerivedEstimateBytes,
        budget.derivedCpuBytes,
    );
    if (derivedCpuBytes !== null) {
        out.derivedCpuBytes = derivedCpuBytes;
        out.derivedCpuCap = DEFAULT_TELEMETRY_CAPS.derivedCpuCap;
    }
    if (Number.isFinite(leaves.cpuDerivedEstimateBytes)) {
        out.totalDerivedCpuBytes = leaves.cpuDerivedEstimateBytes;
    }

    const unifiedBytes = firstFinite(
        budget.resources?.totalBytes,
        budget.totalBytes,
        budget.unifiedBytes,
    );
    if (unifiedBytes !== null) {
        out.unifiedBytes = unifiedBytes;
    }

    const cpuDecodedEstimateBytes = firstFinite(leaves.cpuDecodedEstimateBytes);
    if (cpuDecodedEstimateBytes !== null) {
        out.cpuDecodedEstimateBytes = cpuDecodedEstimateBytes;
    }

    const gpuEquippedMaxComposeMs = firstFinite(
        agentSprites.gpuEquippedMaxComposeMs,
        budget.gpuEquippedMaxComposeMs,
    );
    if (gpuEquippedMaxComposeMs !== null) {
        out.gpuEquippedMaxComposeMs = gpuEquippedMaxComposeMs;
        out.gpuEquippedCapMs = DEFAULT_TELEMETRY_CAPS.gpuEquippedCapMs;
    }

    const pathLookupAvgMs = firstFinite(
        pathDiag.flow?.avgLookupMs,
        pathDiag.lookupAvgMs,
    );
    if (pathLookupAvgMs !== null) {
        out.pathLookupAvgMs = pathLookupAvgMs;
        out.pathLookupCapMs = DEFAULT_TELEMETRY_CAPS.pathLookupCapMs;
    }

    Object.assign(out, meta?.telemetryBudgets);
    const gpuOwnedBytes = firstFinite(
        out.gpuOwnedBytes,
        leaves.gpuOwnedBytes,
        gpuDiag.resources?.totalBytes,
        budget.gpuOwnedBytes,
    );
    if (gpuOwnedBytes !== null) {
        out.gpuOwnedBytes = gpuOwnedBytes;
        const cap = gpuOwnedCapFor(meta?.backend ?? gpuDiag.backend,
            meta?.profile ?? meta?.cvProfile ?? gpuDiag.profile, meta?.adapter ?? gpuDiag.adapter);
        out.gpuOwnedCap = Math.min(cap, firstFinite(gpuDiag.gpuMemoryBudgetBytes, gpuDiag.resources?.gpuMemoryBudgetBytes, cap),
            firstFinite(out.gpuOwnedCap, cap));
    }
    const textures = gpuDiag.resources?.textures;
    const cachedSourceBytes = firstFinite(out.cachedSourceBytes, gpuDiag.cachedTextureBytes, gpuDiag.cachedSourceBytes,
        textures?.pinnedSources + textures?.evictableSources);
    if (cachedSourceBytes !== null) {
        out.cachedSourceBytes = cachedSourceBytes;
        const sourceCap = cachedSourceCapFor(meta?.backend ?? gpuDiag.backend,
            meta?.profile ?? meta?.cvProfile ?? gpuDiag.profile, meta?.adapter ?? gpuDiag.adapter);
        out.cachedSourceCap = Math.min(sourceCap,
            firstFinite(gpuDiag.maxCachedTextureBytes, gpuDiag.cachedTextureCapBytes,
                gpuDiag.gpuMemoryBudgetBytes, gpuDiag.resources?.gpuMemoryBudgetBytes, sourceCap),
            firstFinite(out.cachedSourceCap, sourceCap));
    }

    return out;
}

const REQUIRED_SCHEMA2_BUDGET_KEYS = Object.freeze([
    'derivedCpuBytes',
    'gpuEquippedMaxComposeMs',
    'pathLookupAvgMs',
]);

function requiredBudgetKeysForMeta(meta, explicitKeys = null) {
    if (Array.isArray(explicitKeys)) return explicitKeys;
    const keys = [...REQUIRED_SCHEMA2_BUDGET_KEYS];
    if (meta?.backend === 'webgpu' || meta?.backend === 'webgl') keys.push('gpuOwnedBytes');
    return keys;
}

export function validateVisualCase(dir, {
    caseId = null,
    meta: providedMeta = null,
    ids = manifestIds(),
    requireGoldenBackend = false,
    requireAttribution = false,
    checkAllAttributionFiles = false,
    requireTelemetryBudgets = false,
    requiredBudgetKeys = null,
    allowFallback = false,
    thresholds = DEFAULT_THRESHOLDS,
} = {}) {
    const failures = [];
    let meta = providedMeta;
    if (!meta) {
        try {
            meta = JSON.parse(readFileSync(path.join(dir, 'meta.json'), 'utf8'));
        } catch (error) {
            return { meta: null, failures: [`meta.json: ${error.message}`], compositePng: null, telemetryBudgets: {} };
        }
    }
    failures.push(...metadataFailures(meta, ids));

    const expectedCaseId = caseId ?? meta?.caseId;
    if ((caseId && meta?.caseId !== caseId)
        || !meta?.caseId
        || !['webgpu', 'webgl', 'canvas'].includes(meta?.backend)
        || (requireGoldenBackend && REQUIRED_GOLDEN_CASES.includes(expectedCaseId) && meta.backend !== 'webgpu')) {
        failures.push('meta.json must identify the case and backend');
    }
    if (!meta?.adapter || (!allowFallback && meta.adapter.fallback !== false) || (allowFallback && typeof meta.adapter.fallback !== 'boolean')) {
        failures.push(
            meta?.adapter?.fallback === true
                ? 'adapter.fallback === true (software adapter forbidden)'
                : 'adapter.fallback must be explicitly false',
        );
    }
    if (!meta?.determinism || meta.determinism.selfStableBytes !== true) {
        failures.push('determinism.selfStableBytes is not true');
    }
    if (meta?.determinism?.ladderLevel !== 0 || !Array.isArray(meta?.determinism?.nondeterministicMasks)) {
        failures.push('determinism must report ladder level 0 and a nondeterministicMasks array');
    }
    const fence = meta?.fence;
    if (typeof fence?.terrainKey !== 'string' || !fence.terrainKey.trim()
        || !Number.isSafeInteger(fence.presentGeneration) || fence.presentGeneration < 1
        || !Number.isFinite(fence.greenFillShare) || fence.greenFillShare < 0) {
        failures.push('fence must report a terrain key, positive present generation and valid green-fill share');
    }

    const backing = meta?.backing;
    const validBacking = Array.isArray(backing) && backing.length === 2
        && backing.every((size) => Number.isSafeInteger(size) && size > 0)
        && Number.isSafeInteger(backing[0] * backing[1] * 4);
    if (!validBacking) failures.push('meta.backing must contain two positive pixel dimensions');

    const files = existsSync(dir) ? readdirSync(dir).sort() : [];
    let compositePng = null;
    if (!files.includes('composite.png')) failures.push('composite.png missing');
    for (const file of files.filter((name) => name.endsWith('.png'))) {
        try {
            const png = readPngFile(path.join(dir, file));
            if (file === 'composite.png') compositePng = png;
            if (validBacking && (png.width !== backing[0] || png.height !== backing[1])) {
                failures.push(`${file}: ${png.width}x${png.height} does not match meta.backing ${backing.join('x')}`);
            }
        } catch (error) {
            failures.push(`${file}: ${error.message}`);
        }
    }

    const hasAttrGz = files.includes('attribution.bin.gz');
    const hasAttrRaw = files.includes('attribution.bin');
    const mustHaveAttribution = requireAttribution || Boolean(meta?.attributionFormat);
    if (mustHaveAttribution && !hasAttrGz && !hasAttrRaw) {
        failures.push('required attribution.bin(.gz) missing');
    }
    const attrFilesToCheck = checkAllAttributionFiles
        ? ['attribution.bin', 'attribution.bin.gz'].filter((file) => files.includes(file))
        : (hasAttrGz ? ['attribution.bin.gz'] : hasAttrRaw ? ['attribution.bin'] : []);
    for (const file of attrFilesToCheck) {
        if (!validBacking) continue;
        const expected = backing[0] * backing[1] * 4;
        const filePath = path.join(dir, file);
        try {
            const bytes = file.endsWith('.gz')
                ? gunzipSync(readFileSync(filePath), { maxOutputLength: expected }).length
                : statSync(filePath).size;
            if (bytes !== expected) failures.push(`${file}: expected ${expected} bytes, got ${bytes}`);
        } catch (error) {
            failures.push(`${file}: ${error.message}`);
        }
    }

    const telemetryBudgets = extractTelemetryBudgets(meta);
    const shouldRequireBudgets = meta?.schemaVersion === 2
        && (requireTelemetryBudgets || meta?.telemetryBudgets !== undefined || (Array.isArray(requiredBudgetKeys) && requiredBudgetKeys.length > 0));
    if (shouldRequireBudgets) {
        for (const key of requiredBudgetKeysForMeta(meta, requiredBudgetKeys)) {
            const value = telemetryBudgets[key];
            if (!Number.isFinite(value) || value < 0) {
                failures.push(`telemetryBudgets.${key} missing or invalid for schema 2 capture`);
            }
        }
    }

    failures.push(...structuralFailures({ schemaVersion: meta?.schemaVersion ?? null, structural: meta?.structural }, thresholds));

    return { meta, failures, compositePng, telemetryBudgets };
}

function checkGoldenCase(goldenDir, caseId, thresholds, ids) {
    const dir = path.join(goldenDir, caseId);
    let rawMeta = null;
    try {
        rawMeta = JSON.parse(readFileSync(path.join(dir, 'meta.json'), 'utf8'));
    } catch { /* reported by validateVisualCase */ }
    const checked = validateVisualCase(dir, {
        caseId,
        meta: rawMeta,
        ids,
        requireGoldenBackend: true,
        requireAttribution: Boolean(rawMeta?.attributionFormat),
        checkAllAttributionFiles: true,
        requireTelemetryBudgets: rawMeta?.schemaVersion === 2
            && (rawMeta?.telemetryBudgets !== undefined || rawMeta?.telemetry?.canvasBudget !== undefined),
        thresholds,
    });
    const meta = checked.meta;
    const { verdict, failures } = evaluateVerdict({
        caseId,
        backend: meta?.backend,
        profile: meta?.profile ?? meta?.cvProfile ?? null,
        adapter: meta?.adapter ?? null,
        determinism: meta?.determinism ?? null,
        fence: meta?.fence,
        requireFenceMetadata: true,
        schemaVersion: meta?.schemaVersion ?? null,
        structural: meta?.structural,
        telemetryBudgets: checked.telemetryBudgets,
        thresholds,
        extraFailures: checked.failures,
    });
    return { caseId, verdict, failures: [...new Set(failures)] };
}

export function runVisualGate({
    goldenDir = DEFAULT_GOLDEN_DIR,
    candidateDir = null,
    thresholds = DEFAULT_THRESHOLDS,
} = {}) {
    const ids = manifestIds();
    const directories = statSync(goldenDir, { throwIfNoEntry: false })?.isDirectory()
        ? readdirSync(goldenDir, { withFileTypes: true })
            .filter((entry) => entry.isDirectory())
            .map((entry) => entry.name).sort()
        : [];

    if (!candidateDir) {
        const failures = REQUIRED_GOLDEN_CASES.filter((id) => !directories.includes(id))
            .map((id) => `required golden case missing: ${path.join(goldenDir, id)}`);
        const verdicts = directories.map((id) => checkGoldenCase(goldenDir, id, thresholds, ids));
        return {
            pass: failures.length === 0 && verdicts.every((v) => v.verdict === 'pass'),
            mode: 'golden-integrity',
            goldenDir,
            goldenCases: directories.length,
            failures,
            verdicts,
        };
    }

    const cases = directories.filter((id) =>
        ['meta.json', 'composite.png'].some((file) => existsSync(path.join(goldenDir, id, file))));
    const failures = [];
    if (!existsSync(candidateDir)) failures.push(`candidate directory does not exist: ${candidateDir}`);
    if (cases.length === 0) failures.push(`0 golden cases found under ${goldenDir}`);
    const verdicts = failures.length ? [] : cases.map((caseId) => {
        const refDir = path.join(goldenDir, caseId);
        const candDir = path.join(candidateDir, caseId);
        const required = ['composite.png', 'meta.json'];
        const missing = [refDir, candDir].flatMap((dir) =>
            required.map((file) => path.join(dir, file)).filter((file) => !existsSync(file)));
        if (missing.length) {
            return { caseId, verdict: 'fail', failures: missing.map((file) => `${file} missing`) };
        }
        try {
            const refMeta = JSON.parse(readFileSync(path.join(refDir, 'meta.json'), 'utf8'));
            const refPng = readPngFile(path.join(refDir, 'composite.png'));
            const refHasAttr = ['attribution.bin.gz', 'attribution.bin'].some((file) => existsSync(path.join(refDir, file)));
            const refBudgets = extractTelemetryBudgets(refMeta);
            const refRequiredBudgetKeys = refMeta?.schemaVersion === 2
                ? requiredBudgetKeysForMeta(refMeta).filter((key) => Number.isFinite(refBudgets[key]))
                : [];

            const candCheck = validateVisualCase(candDir, {
                caseId,
                ids,
                requireAttribution: Boolean(refMeta?.attributionFormat || refHasAttr),
                requireTelemetryBudgets: refRequiredBudgetKeys.length > 0,
                requiredBudgetKeys: refRequiredBudgetKeys.length > 0 ? refRequiredBudgetKeys : null,
                thresholds,
            });
            const candMeta = candCheck.meta || {};
            const candPng = candCheck.compositePng || readPngFile(path.join(candDir, 'composite.png'));
            const attrPath = ['attribution.bin.gz', 'attribution.bin']
                .map((file) => path.join(candDir, file))
                .find((file) => existsSync(file));
            const attrReadFailures = [];
            let attrData = null;
            if (attrPath) {
                try {
                    attrData = readAttributionFile(attrPath, candPng.data.length);
                } catch (error) {
                    attrReadFailures.push(error.message);
                }
            }
            const cmp = comparePngBuffers(refPng, candPng, {
                attribution: attrData,
                attributionFormat: candMeta.attributionFormat || 'auto',
                records: candMeta.records || [],
            });

            const result = evaluateVerdict({
                caseId,
                backend: candMeta.backend || 'unknown',
                profile: candMeta.profile ?? candMeta.cvProfile ?? null,
                adapter: candMeta.adapter ?? null,
                determinism: candMeta.determinism ?? null,
                fence: candMeta.fence ?? null,
                requireFenceMetadata: true,
                perceptualByRegion: cmp.perceptualByRegion,
                parityAttribution: cmp.parityAttribution,
                schemaVersion: candMeta.schemaVersion ?? null,
                structural: candMeta.structural || {},
                extraFailures: [
                    ...metadataFailures(refMeta, ids).map(f => 'golden ' + f),
                    ...structuralFailures(refMeta, thresholds).map(f => 'golden ' + f),
                    ...candCheck.failures.map(f => 'candidate ' + f),
                    ...attrReadFailures,
                    ...(candMeta.caseId !== caseId || candMeta.backend !== refMeta.backend
                        ? ['candidate must identify the same case and backend'] : []),
                    ...(refMeta.frontier?.featureMask != null && refMeta.frontier.featureMask !== candMeta.frontier?.featureMask
                        ? ['candidate Frontier feature mask differs from the reference'] : []),
                    ...(refMeta.schemaVersion === 2 && candMeta.schemaVersion === 1
                        ? ['candidate schemaVersion 1 lacks required schema 2 structural observations'] : []),
                ],
                telemetryBudgets: candCheck.telemetryBudgets,
                thresholds,
            });
            return { ...result, failures: [...new Set(result.failures)] };
        } catch (error) {
            return { caseId, verdict: 'fail', failures: [error.message] };
        }
    });

    return {
        pass: failures.length === 0 && verdicts.every((v) => v.verdict === 'pass'),
        mode: 'golden-diff',
        goldenDir,
        candidateDir,
        goldenCases: cases.length,
        failures,
        verdicts,
    };
}

// ---------------------------------------------------------------------- CLI

function parseArgs(argv) {
    const opts = {
        gate: false,
        json: false,
        goldenDir: DEFAULT_GOLDEN_DIR,
        candidateDir: null,
        base: null,
        head: null,
        meta: null,
        attribution: null,
        out: null,
        help: false,
    };
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        if (arg === '--gate') { opts.gate = true; continue; }
        if (arg === '--json') { opts.json = true; continue; }
        if (arg === '--help' || arg === '-h') { opts.help = true; continue; }
        const [flag, inline] = arg.split('=', 2);
        const value = inline ?? argv[++i];
        if (value == null || value === '') throw new Error(`Missing value for ${flag}`);
        switch (flag) {
            case '--golden-dir': opts.goldenDir = path.resolve(process.cwd(), value); break;
            case '--candidate-dir': opts.candidateDir = path.resolve(process.cwd(), value); break;
            case '--base': opts.base = path.resolve(process.cwd(), value); break;
            case '--head': opts.head = path.resolve(process.cwd(), value); break;
            case '--meta': opts.meta = path.resolve(process.cwd(), value); break;
            case '--attribution': opts.attribution = path.resolve(process.cwd(), value); break;
            case '--out': opts.out = path.resolve(process.cwd(), value); break;
            default: throw new Error(`Unknown argument: ${arg}`);
        }
    }
    return opts;
}

function main() {
    const opts = parseArgs(process.argv.slice(2));
    if (opts.help) {
        console.log('Usage: node scripts/visual/compare.mjs --gate [--golden-dir <dir>] [--candidate-dir <dir>] [--json]');
        console.log('       node scripts/visual/compare.mjs --base <png> --head <png> [--meta <json>] [--attribution <bin[.gz]>] [--out <verdict.json>]');
        return;
    }

    if (opts.base && opts.head) {
        const refPng = readPngFile(opts.base);
        const candPng = readPngFile(opts.head);
        if (opts.meta && !existsSync(opts.meta)) {
            throw new Error(`Meta file not found: ${opts.meta}`);
        }
        if (opts.attribution && !existsSync(opts.attribution)) {
            throw new Error(`Attribution file not found: ${opts.attribution}`);
        }
        const meta = opts.meta ? JSON.parse(readFileSync(opts.meta, 'utf8')) : null;
        const attribution = opts.attribution ? readAttributionFile(opts.attribution, candPng.data.length) : null;
        const cmp = comparePngBuffers(refPng, candPng, {
            attribution,
            attributionFormat: meta?.attributionFormat || 'auto',
            records: meta?.records || [],
        });
        const verdict = evaluateVerdict({
            caseId: meta?.caseId || path.basename(opts.head, '.png'),
            backend: meta?.backend || 'unknown',
            profile: meta?.profile ?? meta?.cvProfile ?? null,
            adapter: meta ? (meta.adapter ?? null) : { vendor: null, architecture: null, fallback: false },
            determinism: meta ? (meta.determinism ?? null) : { selfStableBytes: true, ladderLevel: 0, nondeterministicMasks: [] },
            fence: meta ? (meta.fence ?? null) : undefined,
            requireFenceMetadata: Boolean(meta),
            perceptualByRegion: cmp.perceptualByRegion,
            parityAttribution: cmp.parityAttribution,
            schemaVersion: meta ? (meta.schemaVersion ?? null) : 1,
            structural: meta?.structural || {},
            telemetryBudgets: meta ? extractTelemetryBudgets(meta) : {},
            extraFailures: meta ? metadataFailures(meta) : [],
        });
        if (opts.out) {
            mkdirSync(path.dirname(opts.out), { recursive: true });
            writeFileSync(opts.out, `${JSON.stringify(verdict, null, 2)}\n`);
        }
        if (opts.json || !opts.out) {
            console.log(JSON.stringify(verdict, null, 2));
        } else {
            console.log(`[visual:compare] ${verdict.caseId}: ${verdict.verdict.toUpperCase()} (weightedSSIM=${cmp.weightedSsim})`);
        }
        if (verdict.verdict !== 'pass') process.exitCode = 1;
        return;
    }

    const report = runVisualGate({ goldenDir: opts.goldenDir, candidateDir: opts.candidateDir });
    if (opts.json) {
        console.log(JSON.stringify(report, null, 2));
    } else {
        const hint = report.mode === 'golden-integrity' ? ' (pass --candidate-dir <dir> for checkout pixel diff)' : '';
        console.log(`[visual:gate] mode: ${report.mode}${hint}`);
        const failed = report.verdicts.filter((v) => v.verdict !== 'pass');
        console.log(`[visual:gate] ${report.pass ? 'PASS' : 'FAIL'} — ${report.verdicts.length} of ${report.goldenCases} golden case(s) checked.`);
        for (const failure of report.failures) console.error(`  - ${failure}`);
        for (const f of failed) console.error(`  - ${f.caseId}: ${f.failures.join('; ')}`);
    }
    if (!report.pass) process.exitCode = 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    try {
        main();
    } catch (error) {
        console.error(`[visual:compare] FAIL: ${error.stack || error.message}`);
        process.exit(1);
    }
}
