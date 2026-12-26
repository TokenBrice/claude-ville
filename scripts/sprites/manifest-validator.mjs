#!/usr/bin/env node
// Validates that every PNG path implied by manifest.yaml exists, and that no
// orphan PNGs sit in assets/sprites/ outside _placeholder/.

import { readFileSync, existsSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import yaml from 'js-yaml';
import { readPng } from './lib/png.mjs';
import {
    PORTRAIT_FIELDS,
    collectSpriteEntries,
    expectedPathsForEntry,
    loadSpriteManifest,
    palettesPath,
    pathForEntry,
    portraitPathForEntry,
    portraitPathsForEntry,
    repoRoot,
    roomMaskPathForEntry,
    spritesRoot,
    surfaceSidecarPathForEntry,
    undersideSidecarPathForEntry,
} from './manifest-utils.mjs';
import {
    materialExpectedPngPaths,
    validateMaterialContract,
} from './channel-validation.mjs';
import { validateTexelTransforms } from './texel-transform-check.mjs';

const duplicatePngAllowlist = new Set();

// Heuristic thresholds for the "is it a cube?" warnings below. Calibrated
// 2026-07-17 against the four shipped block-cube defects (banner/watchfire/
// portalGlow fill ≈ 0.77-0.78) and healthy isolated sprites (≤0.63).
const CUBE_FILL_RATIO_WARN = 0.72;
const CUBE_OPAQUE_CORNERS_WARN = 2;
const CUBE_CHECK_GROUPS = ['props', 'vegetation', 'accessories', 'statusOverlays', 'equipment'];
const DIMENSION_CHECK_GROUPS = ['props', 'vegetation', 'accessories', 'statusOverlays', 'bridges'];
const REFERENCE_CHECK_GROUPS = ['props', 'vegetation', 'bridges', 'atmosphere', 'terrain', 'statusOverlays'];
// Deliberately unreferenced today (documented keeps); everything else in the
// reference-checked groups should have a live code path.
const UNREFERENCED_ALLOWLIST = new Set([
]);
// Measured maxima for tightly cropped parts and the packed carving atlas.
// An exception for opaque corners must not mask a change in silhouette.
const CUBE_LIMITS = new Map([
    ['building.command.gate', { corners: 4, fill: 1 }],
    ['building.command.banner', { corners: 2, fill: 6574 / 13350 }],
    ['building.command.bannerError', { corners: 2, fill: 6574 / 13350 }],
    ['building.command.bannerLimit', { corners: 2, fill: 6574 / 13350 }],
    ['building.watchtower.door', { corners: 4, fill: 1 }],
    ['building.harbor.door', { corners: 4, fill: 1 }],
    ['building.archive.door', { corners: 4, fill: 1 }],
    ['building.harbor.crane', { corners: 4, fill: 1 }],
    ['building.mine.sheave', { corners: 4, fill: 2718 / 2816 }],
    ['building.portal.portalGlow', { corners: 0, fill: 5062 / 6776 }],
    ['building.taskboard.lanternWest', { corners: 1, fill: 1780 / 2400 }],
    ['building.taskboard.lanternEast', { corners: 0, fill: 1856 / 2400 }],
    ['prop.carvedMotifs', { corners: 0, fill: 1764 / 2304 }],
]);

const CHARACTER_DIRECTIONS = 8;
const CHARACTER_DIRECTION_KEYS = ['s', 'se', 'e', 'ne', 'n', 'nw', 'w', 'sw'];
const CHARACTER_WALK_FRAMES = 6;
const CHARACTER_IDLE_FRAMES = 4;
const CHARACTER_ROWS = CHARACTER_WALK_FRAMES + CHARACTER_IDLE_FRAMES;
const CHARACTER_CELL = 92;
const ALPHA_THRESHOLD = 16;
const MIN_NORMALIZED_WALK_DELTA = 32;
const REQUIRED_EQUIPMENT_MIN_PIXELS = Object.freeze({
    dagger: 8,
    multitool: 10,
    sword: 12,
    greatsword: 18,
    wrench: 18,
    polearm: 16,
    shield: 24,
    swordShield: 32,
});
const CHARACTER_GENERATION_MODES = new Set(['standard', 'pro']);
const REQUIRED_PRO_CHARACTER_IDS = new Set([
    'agent.codex.default',
    'agent.codex.default.b',
    'agent.codex.gpt6astra',
]);

function main() {
    const args = process.argv.slice(2);
    const orphanAllowlist = new Set([
        ...args
            .filter((arg) => arg.startsWith('--allow-orphan='))
            .flatMap((arg) => arg.slice('--allow-orphan='.length).split(','))
            .map((rel) => rel.trim())
            .filter(Boolean),
    ]);

    process.exitCode = validateManifest(loadSpriteManifest(), orphanAllowlist);
}

export function validateManifest(manifest, orphanAllowlist = new Set()) {
    const palettes = yaml.load(readFileSync(palettesPath, 'utf8'));

    const expected = new Set();
    const characterEntries = [];
    const equipmentEntries = [];
    const manifestEntries = [];
    const expectedSurfaceSidecarPaths = new Set();
    for (const e of collectSpriteEntries(manifest)) {
        manifestEntries.push(e);
        if (e.id?.startsWith('agent.')) characterEntries.push(e);
        if (e.id?.startsWith('equipment.')) equipmentEntries.push(e);
        for (const p of expectedPathsForEntry(e)) expected.add(p);
        const roomMask = roomMaskPathForEntry(e);
        if (roomMask) expected.add(roomMask);
        const surfaceSidecar = surfaceSidecarPathForEntry(e);
        if (surfaceSidecar) {
            expected.add(surfaceSidecar);
            expectedSurfaceSidecarPaths.add(surfaceSidecar);
        }
        const undersideSidecar = undersideSidecarPathForEntry(e);
        if (undersideSidecar) expected.add(undersideSidecar);
    }
    const expectedMaterialPngPaths = materialExpectedPngPaths(manifest);
    for (const path of expectedMaterialPngPaths) expected.add(path);
    for (const path of expectedSurfaceSidecarPaths) expectedMaterialPngPaths.add(path);

    let invalidManifest = 0;
    for (const entry of manifestEntries) {
        invalidManifest += validateManifestEntry(entry);
    }

    let missing = 0;
    for (const rel of expected) {
        const abs = join(spritesRoot, rel);
        if (!existsSync(abs)) {
            console.error(`MISSING: ${rel}`);
            missing++;
        }
    }

    const found = new Set();
    function walk(dir) {
        for (const name of readdirSync(dir)) {
            if (name === '_placeholder') continue;
            const p = join(dir, name);
            if (statSync(p).isDirectory()) walk(p);
            else if (name.endsWith('.png')) found.add(relative(spritesRoot, p));
        }
    }
    walk(spritesRoot);

    let orphans = 0;
    let allowlistedOrphans = 0;
    for (const f of found) {
        if (!expected.has(f)) {
            if (orphanAllowlist.has(f)) {
                console.warn(`ORPHAN ALLOWLISTED: ${f}`);
                allowlistedOrphans++;
            } else {
                console.error(`ORPHAN: ${f}`);
                orphans++;
            }
        }
    }

    const { duplicatePngs, allowlistedDuplicatePngGroups } = validateDuplicatePngs(found, expected, expectedMaterialPngPaths);

    let invalidCharacters = 0;
    for (const entry of characterEntries) {
        invalidCharacters += validateCharacterSheet(entry);
    }

    let invalidEquipment = 0;
    for (const entry of equipmentEntries) {
        invalidEquipment += validateEquipmentPng(entry);
    }

    let invalidAtmosphere = 0;
    for (const entry of manifest.atmosphere || []) {
        invalidAtmosphere += validateAtmospherePng(entry);
    }

    const invalidPalettes = validatePaletteParity(manifest, palettes);
    const materialValidation = validateMaterialContract(manifest);
    const invalidMaterialAssets = materialValidation.errors;
    const invalidTexelTransforms = validateTexelTransforms({ root: repoRoot, manifestEntries });

    const unreferencedIds = validateReferencedIds(manifest);
    const warnings = warnOnDimensionDrift(manifest) + warnOnBlockCubes(manifest) + materialValidation.warnings;

    console.log(`expected: ${expected.size}  missing: ${missing}  orphan PNGs: ${orphans}  allowlisted orphan PNGs: ${allowlistedOrphans}  duplicate PNG groups: ${duplicatePngs}  allowlisted duplicate PNG groups: ${allowlistedDuplicatePngGroups}  invalid manifest entries: ${invalidManifest}  invalid palette mirrors: ${invalidPalettes}  invalid character sheets: ${invalidCharacters}  invalid equipment PNGs: ${invalidEquipment}  invalid atmosphere PNGs: ${invalidAtmosphere}  invalid material/atlas assets: ${invalidMaterialAssets}  texel transform violations: ${invalidTexelTransforms}  unreferenced IDs: ${unreferencedIds}  warnings: ${warnings}`);
    const errors = missing + orphans + duplicatePngs + invalidManifest + invalidPalettes + invalidCharacters
        + invalidEquipment + invalidAtmosphere + invalidMaterialAssets + invalidTexelTransforms + unreferencedIds;
    return errors > 0 ? 1 : 0;
}

function duplicateGroupKey(paths) {
    return [...paths].sort().join('|');
}

function validateDuplicatePngs(files, expected, expectedMaterialPngPaths) {
    const groups = new Map();
    let errors = 0;
    for (const rel of files) {
        if (!expected.has(rel)) continue;
        // Companion channels are semantic data, not albedo art. Empty
        // emissive masks and flat occluders are intentionally byte-identical;
        // validate them through the material contract instead of the art-copy
        // detector below.
        if (expectedMaterialPngPaths.has(rel)) continue;
        const abs = join(spritesRoot, rel);
        try {
            const hash = createHash('sha256').update(readFileSync(abs)).digest('hex');
            const paths = groups.get(hash) || [];
            paths.push(rel);
            groups.set(hash, paths);
        } catch (err) {
            console.error(`INVALID PNG: ${rel} cannot be hashed (${err.message})`);
            errors++;
        }
    }

    let duplicates = errors;
    let allowlisted = 0;
    for (const [hash, paths] of groups) {
        if (paths.length < 2) continue;
        const key = duplicateGroupKey(paths);
        if (duplicatePngAllowlist.has(key)) {
            console.warn(`DUPLICATE PNG ALLOWLISTED: ${paths.join(', ')}`);
            allowlisted++;
            continue;
        }
        console.error(`DUPLICATE PNG: ${paths.join(', ')} share ${hash}`);
        duplicates++;
    }

    return { duplicatePngs: duplicates, allowlistedDuplicatePngGroups: allowlisted };
}

function validateManifestEntry(entry) {
    if (!entry?.id) return 0;

    let errors = 0;
    if (entry.id.startsWith('agent.')) {
        if (!Number.isInteger(entry.generationSize)
            || entry.generationSize < 32
            || entry.generationSize > 128) {
            console.error(`INVALID MANIFEST: ${entry.id} generationSize must be an integer from 32 through 128`);
            errors++;
        }

        const mode = entry.generationMode === undefined ? 'standard' : String(entry.generationMode);
        if (!CHARACTER_GENERATION_MODES.has(mode)) {
            console.error(`INVALID MANIFEST: ${entry.id} has unsupported generationMode "${entry.generationMode}"`);
            errors++;
        }
        errors += validateCharacterLedger(entry);
        errors += validateActionStrip(entry);
    }

    if (REQUIRED_PRO_CHARACTER_IDS.has(entry.id) && entry.generationMode !== 'pro') {
        console.error(`INVALID MANIFEST: ${entry.id} must set generationMode: pro for Codex equipment coherence bakes`);
        errors++;
    }

    if (entry.id.startsWith('building.')) {
        errors += validateBuildingManifestEntry(entry);
    }

    if (entry.id.startsWith('bridge.') && entry.lights !== undefined) {
        errors += validateBridgeLights(entry);
    }

    return errors;
}

// BR-6 / C2 — a bridge sprite's night light points (IsometricRenderer
// `_bridgeLightFixtures`): `at` an integer sprite px inside the sprite, a
// non-negative `height`, and an optional `radius` under the street lamps'
// 66 px pool.
function validateBridgeLights(entry) {
    const width = entry.width ?? entry.size;
    const height = entry.height ?? entry.size;
    if (!Array.isArray(entry.lights) || !entry.lights.length) {
        console.error(`INVALID MANIFEST: ${entry.id} lights must be a non-empty list`);
        return 1;
    }
    let errors = 0;
    entry.lights.forEach((light, index) => {
        const [x, y] = Array.isArray(light?.at) ? light.at : [];
        const problems = [];
        if (!Number.isInteger(x) || !Number.isInteger(y) || x < 0 || y < 0 || x >= width || y >= height) problems.push(`at must be integer sprite px inside ${width}x${height}`);
        if (!Number.isFinite(light?.height) || light.height < 0) problems.push('height must be a non-negative number');
        if (light?.radius !== undefined && !(Number.isFinite(light.radius) && light.radius > 0 && light.radius < 66)) problems.push('radius must be under 66 world px');
        for (const problem of problems) console.error(`INVALID MANIFEST: ${entry.id} lights[${index}] ${problem}`);
        errors += problems.length;
    });
    return errors;
}

function validateCharacterLedger(entry) {
    let errors = 0;
    const invalid = (message) => {
        console.error(`INVALID MANIFEST: ${entry.id} ${message}`);
        errors++;
    };
    const record = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
    if (entry.animationGroups !== undefined) {
        if (!record(entry.animationGroups)) invalid('animationGroups must be a named mapping');
        else {
            const occupied = new Set();
            for (const [name, group] of Object.entries(entry.animationGroups)) {
                const rows = group?.rows;
                if (!name.trim() || !record(group) || !Array.isArray(rows) || rows.length !== 2
                    || !rows.every(Number.isInteger) || rows[0] < 0 || rows[1] < rows[0] || rows[1] >= CHARACTER_ROWS) {
                    invalid(`animationGroups.${name} rows must be an inclusive range inside 0–${CHARACTER_ROWS - 1}`);
                    continue;
                }
                for (let row = rows[0]; row <= rows[1]; row++) {
                    if (occupied.has(row)) invalid(`animationGroups.${name} overlaps row ${row}`);
                    occupied.add(row);
                }
            }
        }
    }
    if (entry.provenance !== undefined) {
        if (!record(entry.provenance)) invalid('provenance must be a mapping');
        else {
            for (const key of ['characterId', 'animationGroupId']) {
                if (entry.provenance[key] !== undefined
                    && (typeof entry.provenance[key] !== 'string' || !entry.provenance[key].trim())) {
                    invalid(`provenance.${key} must be a non-empty string`);
                }
            }
            const size = entry.provenance.generationSize;
            if (size !== undefined && (!Number.isInteger(size) || size < 32 || size > 128)) {
                invalid('provenance.generationSize must be an integer from 32 through 128 (including 76 and 92)');
            }
            const mode = entry.provenance.generationMode;
            if (mode !== undefined && !CHARACTER_GENERATION_MODES.has(mode)) invalid('provenance.generationMode must be standard or pro');
        }
    }
    // Optional head-and-shoulders crop, in cell-local pixels of the composed
    // south idle frame, consumed by the Dashboard/panel avatar surfaces.
    if (entry.portraitCrop !== undefined) {
        const crop = entry.portraitCrop;
        if (!record(crop)) invalid('portraitCrop must be a mapping of x, y, w, h');
        else {
            const cell = Number(entry.size) || CHARACTER_CELL;
            const values = ['x', 'y', 'w', 'h'].map((key) => crop[key]);
            if (!values.every(Number.isInteger) || values.some((value) => value < 0)) {
                invalid('portraitCrop x, y, w, h must be non-negative integers');
            } else if (crop.w <= 0 || crop.h <= 0 || crop.x + crop.w > cell || crop.y + crop.h > cell) {
                invalid(`portraitCrop must be a positive rectangle inside the ${cell}px cell`);
            }
        }
    }
    for (const field of PORTRAIT_FIELDS) {
        if (entry[field] === undefined) continue;
        if (typeof entry[field] !== 'string' || !entry[field].trim()) {
            invalid(`${field} must be a non-empty relative PNG path`);
        } else {
            const rel = portraitPathForEntry(entry, field);
            const expectedPrefix = `characters/${entry.id}/`;
            if (!rel || !rel.startsWith(expectedPrefix) || !rel.endsWith('.png') || rel.includes('..')) {
                invalid(`${field} must sit under ${expectedPrefix}*.png (got ${entry[field]})`);
            }
        }
    }
    return errors;
}

// C2: the strip is optional, but a declared strip must be servable — 8 direction
// columns of the engine cell, named groups inside the PNG's real row count, and
// a hold row inside its own group.
function validateActionStrip(entry) {
    if (entry.actionStrip === undefined) return 0;
    let errors = 0;
    const invalid = (message) => {
        console.error(`INVALID MANIFEST: ${entry.id} actionStrip ${message}`);
        errors++;
    };
    const strip = entry.actionStrip;
    if (strip === null || typeof strip !== 'object' || Array.isArray(strip)) {
        invalid('must be a mapping');
        return errors;
    }
    const expectedPath = `characters/${entry.id}/actions.png`;
    if (strip.path !== expectedPath) invalid(`path must be ${expectedPath}`);
    if (strip.cell !== CHARACTER_CELL) invalid(`cell must be ${CHARACTER_CELL}`);
    if (strip.grip !== undefined) {
        if (!['right', 'left', 'both'].includes(strip.grip?.hand)) invalid('grip.hand must be right, left or both');
        if (typeof strip.grip?.sheathe !== 'boolean') invalid('grip.sheathe must be a boolean');
    }
    if (strip.provenance !== undefined) {
        const { characterId, animationGroupId, generationSize } = strip.provenance || {};
        if (typeof characterId !== 'string' || !characterId.trim()) invalid('provenance.characterId must be a non-empty string');
        if (animationGroupId !== undefined && (typeof animationGroupId !== 'string' || !animationGroupId.trim())) {
            invalid('provenance.animationGroupId must be a non-empty string');
        }
        // v3 animates at the source rig's export canvas, which can exceed the
        // 128px character request range and is capped at 256px.
        if (!Number.isInteger(generationSize) || generationSize < 16 || generationSize > 256) {
            invalid('provenance.generationSize must be an integer from 16 through 256');
        }
    }

    const abs = join(spritesRoot, expectedPath);
    let png = null;
    if (existsSync(abs)) {
        try {
            png = readPng(abs);
        } catch (err) {
            invalid(`PNG cannot be decoded (${err.message})`);
        }
    }
    const cell = Number.isInteger(strip.cell) && strip.cell > 0 ? strip.cell : CHARACTER_CELL;
    if (png) {
        if (png.width !== CHARACTER_DIRECTIONS * cell) {
            invalid(`PNG is ${png.width}px wide, expected ${CHARACTER_DIRECTIONS * cell}`);
        }
        if (png.height < cell || png.height % cell !== 0) {
            invalid(`PNG height ${png.height} is not whole ${cell}px rows`);
        }
    }
    const rows = png && png.height % cell === 0 ? png.height / cell : null;
    const groups = strip.groups;
    if (groups === null || typeof groups !== 'object' || Array.isArray(groups) || !Object.keys(groups).length) {
        invalid('groups must be a non-empty named mapping');
        return errors;
    }
    const occupied = new Set();
    for (const [name, group] of Object.entries(groups)) {
        const range = group?.rows;
        if (!name.trim() || !Array.isArray(range) || range.length !== 2 || !range.every(Number.isInteger)
            || range[0] < 0 || range[1] < range[0] || (rows !== null && range[1] >= rows)) {
            invalid(`groups.${name} rows must be an inclusive range inside the strip's ${rows ?? 'declared'} rows`);
            continue;
        }
        for (let row = range[0]; row <= range[1]; row++) {
            if (occupied.has(row)) invalid(`groups.${name} overlaps row ${row}`);
            occupied.add(row);
        }
        const hold = group.hold;
        if (hold !== undefined && (!Number.isInteger(hold) || hold < range[0] || hold > range[1])) {
            invalid(`groups.${name} hold must be a row inside ${range.join('–')}`);
        }
        // 7.3 — work/wait groups author only some facings and mark the
        // WorkDownbeats contact frame (group-relative) and point (cell px).
        const facings = ['s', 'se', 'e', 'ne', 'n', 'nw', 'w', 'sw'];
        if (group.directions !== undefined
            && (!Array.isArray(group.directions) || !group.directions.length || group.directions.some((dir) => !facings.includes(dir)))) {
            invalid(`groups.${name} directions must be a non-empty list of ${facings.join('/')}`);
        }
        if (group.contactFrame !== undefined
            && (!Number.isInteger(group.contactFrame) || group.contactFrame < 0 || group.contactFrame > range[1] - range[0])) {
            invalid(`groups.${name} contactFrame must be a frame index inside the group`);
        }
        if (group.contact !== undefined && (group.contact === null || typeof group.contact !== 'object'
            || Object.entries(group.contact).some(([dir, point]) => !facings.includes(dir) || !Array.isArray(point)
                || point.length !== 2 || !point.every((value) => Number.isInteger(value) && value >= 0 && value < cell)))) {
            invalid(`groups.${name} contact must map facings to [x, y] cell px`);
        }
    }
    return errors;
}

function validateBuildingManifestEntry(entry) {
    let errors = 0;
    const width = Number(entry.width);
    const height = Number(entry.height);
    if (!Number.isInteger(width) || width <= 0 || !Number.isInteger(height) || height <= 0) {
        console.error(`INVALID BUILDING: ${entry.id} must declare positive integer width and height`);
        return 1;
    }
    if (!Array.isArray(entry.anchor) || entry.anchor.length !== 2) {
        console.error(`INVALID BUILDING: ${entry.id} must declare anchor: [x, y]`);
        errors++;
    } else {
        const [x, y] = entry.anchor.map(Number);
        if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || y < 0 || x >= width || y >= height) {
            console.error(`INVALID BUILDING: ${entry.id} anchor [${entry.anchor.join(', ')}] is outside ${width}x${height}`);
            errors++;
        }
    }
    if (entry.splitForOcclusion) {
        const horizon = Number(entry.horizonY);
        if (!Number.isFinite(horizon) || horizon <= 0 || horizon >= height) {
            console.error(`INVALID BUILDING: ${entry.id} splitForOcclusion requires horizonY inside 1..${height - 1}`);
            errors++;
        }
    }

    const png = readPngQuietly(pathForEntry(entry));
    if (png && (png.width !== width || png.height !== height)) {
        console.error(`INVALID BUILDING: ${entry.id} PNG is ${png.width}x${png.height}, manifest declares ${width}x${height}`);
        errors++;
    }
    if (entry.portrait !== undefined) {
        if (typeof entry.portrait !== 'string' || !entry.portrait.trim()) {
            console.error(`INVALID BUILDING: ${entry.id} portrait must be a non-empty relative PNG path`);
            errors++;
        } else {
            const rel = portraitPathForEntry(entry);
            const expectedPrefix = `buildings/${entry.id}/`;
            if (!rel || !rel.startsWith(expectedPrefix) || !rel.endsWith('.png') || rel.includes('..')) {
                console.error(`INVALID BUILDING: ${entry.id} portrait must sit under ${expectedPrefix}*.png (got ${entry.portrait})`);
                errors++;
            } else {
                errors += validatePortraitPng(entry);
            }
        }
    }
    errors += validateStructureMask(entry, width, height);
    return errors;
}

function validateStructureMask(entry, width, height) {
    const mask = entry.structureMask;
    if (mask == null) return 0;
    const shapes = mask.shapes;
    if (!Array.isArray(shapes) || shapes.length === 0) {
        console.error(`INVALID BUILDING: ${entry.id} structureMask must declare at least one shape`);
        return 1;
    }
    let errors = 0;
    const inBounds = (x, y) => Number.isFinite(x) && Number.isFinite(y)
        && x >= 0 && y >= 0 && x <= width && y <= height;
    for (const [index, shape] of shapes.entries()) {
        if (Array.isArray(shape?.rect) && shape.rect.length === 4) {
            const [x, y, w, h] = shape.rect.map(Number);
            if (!inBounds(x, y) || !Number.isFinite(w) || !Number.isFinite(h)
                || w <= 0 || h <= 0 || x + w > width || y + h > height) {
                console.error(`INVALID BUILDING: ${entry.id} structureMask.shapes[${index}].rect is outside ${width}x${height}`);
                errors++;
            }
            continue;
        }
        if (Array.isArray(shape?.polygon) && shape.polygon.length >= 3) {
            if (shape.polygon.some((point) => !Array.isArray(point) || point.length !== 2
                || !inBounds(Number(point[0]), Number(point[1])))) {
                console.error(`INVALID BUILDING: ${entry.id} structureMask.shapes[${index}].polygon is outside ${width}x${height}`);
                errors++;
            }
            continue;
        }
        console.error(`INVALID BUILDING: ${entry.id} structureMask.shapes[${index}] must declare rect or polygon geometry`);
        errors++;
    }
    if (mask.siteColorCutout != null) {
        const family = mask.siteColorCutout.family;
        const fromY = Number(mask.siteColorCutout.fromY);
        const validFamily = family === 'grass' || family === 'grass-and-retaining';
        const lipFromY = Number(mask.siteColorCutout.lipFromY);
        const invalidLip = family === 'grass-and-retaining'
            && (!Number.isFinite(lipFromY) || lipFromY < fromY || lipFromY >= height);
        const eraseFromY = Number(mask.siteColorCutout.eraseOutsideProtectFromY);
        const hasErase = mask.siteColorCutout.eraseOutsideProtectFromY != null;
        const protectShapes = mask.siteColorCutout.protectShapes;
        const invalidProtect = hasErase && (
            !Number.isFinite(eraseFromY)
            || eraseFromY < fromY
            || eraseFromY >= height
            || !Array.isArray(protectShapes)
            || protectShapes.length === 0
        );
        if (!validFamily || !Number.isFinite(fromY) || fromY < 0 || fromY >= height || invalidLip || invalidProtect) {
            console.error(`INVALID BUILDING: ${entry.id} has invalid structureMask.siteColorCutout`);
            errors++;
        }
    }
    return errors;
}

function validatePaletteParity(manifest, palettes) {
    if (!deepEqualCanonical(manifest.palettes || {}, palettes || {})) {
        console.error(`INVALID PALETTES: palettes.yaml must exactly mirror the palettes block in manifest.yaml`);
        return 1;
    }
    return 0;
}

function deepEqualCanonical(left, right) {
    return JSON.stringify(canonicalize(left)) === JSON.stringify(canonicalize(right));
}

function canonicalize(value) {
    if (Array.isArray(value)) return value.map(canonicalize);
    if (!value || typeof value !== 'object') return value;
    return Object.fromEntries(
        Object.keys(value)
            .sort()
            .map((key) => [key, canonicalize(value[key])])
    );
}

function validateCharacterSheet(entry) {
    const rel = pathForEntry(entry);
    if (!rel) return 0;
    const abs = join(spritesRoot, rel);
    if (!existsSync(abs)) return 0;

    const cell = Number(entry.size) || CHARACTER_CELL;
    const expectedWidth = CHARACTER_DIRECTIONS * cell;
    const expectedHeight = (CHARACTER_WALK_FRAMES + CHARACTER_IDLE_FRAMES) * cell;
    let png;
    try {
        png = readPng(abs);
    } catch (err) {
        console.error(`INVALID CHARACTER: ${rel} cannot be decoded (${err.message})`);
        return 1;
    }

    let errors = 0;
    if (png.width !== expectedWidth || png.height !== expectedHeight) {
        console.error(`INVALID CHARACTER: ${rel} is ${png.width}x${png.height}, expected ${expectedWidth}x${expectedHeight}`);
        errors++;
    }

    if (cell !== CHARACTER_CELL) {
        console.error(`INVALID CHARACTER: ${entry.id} uses ${cell}px cells, expected canonical ${CHARACTER_CELL}px cells`);
        errors++;
    }

    if (!hasRealWalkMotion(png, cell)) {
        console.error(`INVALID CHARACTER: ${rel} walk frames look like a bobbed duplicate pose; regenerate real gait frames`);
        errors++;
    }
    errors += validateRequiredEquipment(entry, png, cell, rel);
    errors += validatePortraitPng(entry);
    errors += validateActionStripPng(entry);
    return errors;
}

const ACTION_STRIP_DIRECTIONS = Object.freeze(['s', 'se', 'e', 'ne', 'n', 'nw', 'w', 'sw']);

export function validateActionStripDirectionCells(png, strip, rel) {
    if (!strip?.groups || typeof strip.groups !== 'object') return 0;
    const cell = Number(strip.cell) || CHARACTER_CELL;
    let errors = 0;
    for (const [groupName, group] of Object.entries(strip.groups)) {
        if (!Array.isArray(group?.directions) || !Array.isArray(group?.rows) || group.rows.length < 2) continue;
        const allowed = new Set(group.directions);
        const [r0, r1] = group.rows.map(Number);
        if (!Number.isInteger(r0) || !Number.isInteger(r1) || r0 < 0 || r1 < r0) continue;
        for (let d = 0; d < ACTION_STRIP_DIRECTIONS.length; d++) {
            const dir = ACTION_STRIP_DIRECTIONS[d];
            if (allowed.has(dir)) continue;
            let opaque = 0;
            const x0 = d * cell;
            const x1 = Math.min(png.width, (d + 1) * cell);
            const y0 = r0 * cell;
            const y1 = Math.min(png.height, (r1 + 1) * cell);
            for (let y = y0; y < y1; y++) {
                for (let x = x0; x < x1; x++) {
                    if (png.data[(y * png.width + x) * 4 + 3] > 0) opaque++;
                }
            }
            if (opaque > 0) {
                console.error(
                    `INVALID ACTION STRIP: ${rel} group ${groupName} paints ${opaque} opaque px in undeclared direction ${dir}`,
                );
                errors++;
            }
        }
    }
    return errors;
}

function validateActionStripPng(entry) {
    const strip = entry?.actionStrip;
    if (!strip || typeof strip.path !== 'string' || !strip.path.trim()) return 0;
    const rel = strip.path.trim().replace(/^\/+/, '').replace(/^assets\/sprites\//, '');
    const abs = join(spritesRoot, rel);
    if (!existsSync(abs)) return 0;
    let png;
    try {
        png = readPng(abs);
    } catch (err) {
        console.error(`INVALID ACTION STRIP: ${rel} cannot be decoded (${err.message})`);
        return 1;
    }
    return validateActionStripDirectionCells(png, strip, rel);
}

const PORTRAIT_BUST_SIZE = 64;

export function validatePortraitImageData(png, rel) {
    let errors = 0;
    if (png.width !== PORTRAIT_BUST_SIZE || png.height !== PORTRAIT_BUST_SIZE) {
        console.error(`INVALID PORTRAIT: ${rel} is ${png.width}x${png.height}, expected ${PORTRAIT_BUST_SIZE}x${PORTRAIT_BUST_SIZE}`);
        errors++;
    }
    let opaque = 0;
    let semi = 0;
    for (let i = 3; i < png.data.length; i += 4) {
        const a = png.data[i];
        if (a === 255) opaque++;
        else if (a > 0) semi++;
    }
    if (opaque === 0) {
        console.error(`INVALID PORTRAIT: ${rel} has no opaque pixels`);
        errors++;
    }
    if (semi > 0) {
        console.error(`INVALID PORTRAIT: ${rel} contains ${semi} semi-transparent pixels (expected binary alpha)`);
        errors++;
    }
    return errors;
}

function validatePortraitPng(entry) {
    const rels = portraitPathsForEntry(entry);
    if (!rels.length) return 0;

    let errors = 0;
    for (const rel of rels) {
        const abs = join(spritesRoot, rel);
        if (!existsSync(abs)) continue;

        let png;
        try {
            png = readPng(abs);
        } catch (err) {
            console.error(`INVALID PORTRAIT: ${rel} cannot be decoded (${err.message})`);
            errors++;
            continue;
        }
        errors += validatePortraitImageData(png, rel);
    }
    return errors;
}

function validateEquipmentPng(entry) {
    const rel = pathForEntry(entry);
    if (!rel) return 0;
    const abs = join(spritesRoot, rel);
    if (!existsSync(abs)) return 0;

    const expected = expectedEquipmentDimensions(entry);
    let png;
    try {
        png = readPng(abs);
    } catch (err) {
        console.error(`INVALID EQUIPMENT: ${rel} cannot be decoded (${err.message})`);
        return 1;
    }

    let errors = 0;
    if (expected && (png.width !== expected.width || png.height !== expected.height)) {
        console.error(`INVALID EQUIPMENT: ${rel} is ${png.width}x${png.height}, expected ${expected.width}x${expected.height}`);
        errors++;
    }

    const anchor = entry.anchor;
    if (!Array.isArray(anchor) || anchor.length < 2) {
        console.error(`INVALID EQUIPMENT: ${entry.id} must define anchor: [x, y] for the grip point`);
        errors++;
    } else {
        const [x, y] = anchor.map(Number);
        if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || y < 0 || x >= png.width || y >= png.height) {
            console.error(`INVALID EQUIPMENT: ${entry.id} anchor [${anchor.join(', ')}] is outside ${png.width}x${png.height}`);
            errors++;
        }
    }

    return errors;
}

function expectedEquipmentDimensions(entry) {
    const width = Number(entry.width);
    const height = Number(entry.height);
    if (Number.isFinite(width) && Number.isFinite(height)) {
        return { width, height };
    }

    const size = Number(entry.size);
    if (!Number.isFinite(size)) return null;
    return { width: size, height: size };
}

function validateAtmospherePng(entry) {
    const rel = pathForEntry(entry);
    if (!rel) return 0;
    const abs = join(spritesRoot, rel);
    if (!existsSync(abs)) return 0;

    const expected = expectedAtmosphereDimensions(entry);
    if (!expected) return 0;

    let png;
    try {
        png = readPng(abs);
    } catch (err) {
        console.error(`INVALID ATMOSPHERE: ${rel} cannot be decoded (${err.message})`);
        return 1;
    }

    if (png.width === expected.width && png.height === expected.height) return 0;
    console.error(`INVALID ATMOSPHERE: ${rel} is ${png.width}x${png.height}, expected ${expected.width}x${expected.height}`);
    return 1;
}

function expectedAtmosphereDimensions(entry) {
    const width = Number(entry.width);
    const height = Number(entry.height);
    if (Number.isFinite(width) && Number.isFinite(height)) {
        return { width, height };
    }

    const size = Number(entry.size);
    if (!Number.isFinite(size)) return null;
    if (entry.tool === 'tileset') {
        return { width: size * 2, height: size * 2 };
    }
    return { width: size, height: size };
}

// ─── Warnings (non-fatal) ────────────────────────────────────────────────────

function declaredDimensions(entry) {
    const width = Number(entry?.width);
    const height = Number(entry?.height);
    if (Number.isFinite(width) && Number.isFinite(height)) return { width, height };
    const size = Number(entry?.size);
    if (Number.isFinite(size)) return { width: size, height: size };
    return null;
}

function readPngQuietly(rel) {
    const abs = join(spritesRoot, rel);
    if (!existsSync(abs)) return null;
    try {
        return readPng(abs);
    } catch {
        return null;
    }
}

// PNG dimensions vs the manifest `size`/`width`/`height` declaration. Groups
// with their own hard checks (characters, equipment, atmosphere, terrain,
// building bases) are skipped here.
function warnOnDimensionDrift(manifest) {
    let warnings = 0;
    const check = (entry, rel, label) => {
        const dims = declaredDimensions(entry);
        if (!dims || !rel) return;
        const png = readPngQuietly(rel);
        if (!png) return;
        if (png.width !== dims.width || png.height !== dims.height) {
            console.warn(`WARN DIMENSION: ${label} ${rel} is ${png.width}x${png.height}, manifest declares ${dims.width}x${dims.height}`);
            warnings++;
        }
    };
    for (const group of DIMENSION_CHECK_GROUPS) {
        for (const entry of manifest[group] || []) {
            check(entry, pathForEntry(entry), entry.id);
        }
    }
    for (const building of manifest.buildings || []) {
        for (const [name, layer] of Object.entries(building.layers || {})) {
            if (name === 'base') continue;
            check(layer, `buildings/${building.id}/${name}.png`, `${building.id}.${name}`);
        }
    }
    return warnings;
}

// Corner-alpha + fill-ratio "is it a cube?" heuristic. Isolated-object sprites
// must have transparent corners and an airy silhouette; a baked block cube
// packs ~77%+ of the canvas opaque (the four shipped defects measured
// 0.77-0.78; healthy sprites sit ≤0.63). Bridges are excluded: per-tile plank
// assets legitimately fill their tile.
export function warnOnBlockCubes(manifest, read = readPngQuietly) {
    let warnings = 0;
    const check = (rel, label) => {
        if (!rel) return;
        const limits = CUBE_LIMITS.get(label);
        const png = read(rel);
        if (!png) return;
        const stats = alphaCoverage(png);
        if (limits ? stats.opaqueCorners > limits.corners : stats.opaqueCorners >= CUBE_OPAQUE_CORNERS_WARN) {
            console.warn(`WARN CUBE?: ${label} ${rel} has ${stats.opaqueCorners} opaque corners — baked background?`);
            warnings++;
        }
        if (limits ? stats.fillRatio > limits.fill : stats.fillRatio >= CUBE_FILL_RATIO_WARN) {
            console.warn(`WARN CUBE?: ${label} ${rel} fills ${(stats.fillRatio * 100).toFixed(0)}% of its canvas — reads as a solid block; verify it is not a baked cube`);
            warnings++;
        }
    };
    for (const group of CUBE_CHECK_GROUPS) {
        for (const entry of manifest[group] || []) {
            check(pathForEntry(entry), entry.id);
        }
    }
    for (const building of manifest.buildings || []) {
        for (const [name, layer] of Object.entries(building.layers || {})) {
            if (name === 'base') continue;
            check(`buildings/${building.id}/${name}.png`, `${building.id}.${name}`);
        }
    }
    return warnings;
}

function alphaCoverage(png) {
    let opaque = 0;
    for (let i = 0; i < png.width * png.height; i++) {
        if (png.data[i * 4 + 3] > ALPHA_THRESHOLD) opaque++;
    }
    const corners = [
        [0, 0],
        [png.width - 1, 0],
        [0, png.height - 1],
        [png.width - 1, png.height - 1],
    ].filter(([x, y]) => png.data[(png.width * y + x) * 4 + 3] > ALPHA_THRESHOLD).length;
    return { fillRatio: opaque / (png.width * png.height), opaqueCorners: corners };
}

// Look for literal IDs and declared asset URLs before checking the known
// runtime ID builders.
function validateReferencedIds(manifest) {
    const source = collectSourceText();
    const internalRefs = manifestInternalReferences(manifest);
    let errors = 0;
    for (const group of REFERENCE_CHECK_GROUPS) {
        for (const entry of manifest[group] || []) {
            const id = entry?.id;
            if (!id || UNREFERENCED_ALLOWLIST.has(id)) continue;
            if (internalRefs.has(id) || isReferenced(entry, source)) continue;
            console.error(`UNREFERENCED: ${id} has no code reference`);
            errors++;
        }
    }
    return errors;
}

// Ids another manifest entry points at (e.g. building `lightOverlay` values are
// consumed generically by BuildingSprite, so they never appear in source).
function manifestInternalReferences(manifest) {
    const refs = new Set();
    for (const entry of collectSpriteEntries(manifest)) {
        if (typeof entry?.lightOverlay === 'string') refs.add(entry.lightOverlay);
    }
    return refs;
}

function isReferenced(entry, source) {
    const { id, assetPath } = entry;
    if (hasLiteral(source, id)) return true;
    if (assetPath) {
        const url = `assets/sprites/${pathForEntry(entry)}`;
        if (hasLiteral(source, assetPath) || hasLiteral(source, url) || hasLiteral(source, `/${url}`)) return true;
    }
    if (/^veg\.tree\.[^.]+\.[^.]+$/.test(id) && source.includes('veg.tree.${')) return true;
    if (/^veg\.boulder\.[^.]+\.[^.]+$/.test(id) && source.includes('veg.boulder.${')) return true;
    if (/^bridge\.(ew|ns)$/.test(id) && source.includes('bridge.${')) return true;
    if (/^dock\.(ew|ns)$/.test(id) && source.includes('dock.${')) return true;
    if (/^bridge\.landmark\.[^.]+\.[^.]+$/.test(id) && source.includes('bridge.landmark.${')) return true;
    if (/^bridge\.landmark\.[^.]+\.[^.]+\.(winter|autumn)$/.test(id) && source.includes('${id}.winter') && source.includes('${id}.autumn')) return true;
    if (id.startsWith('prop.') && source.includes('prop.${')) {
        const suffix = id.slice('prop.'.length);
        if (!suffix.includes('.') && (source.includes(`'${suffix}'`) || source.includes(`"${suffix}"`))) return true;
    }
    return false;
}

function hasLiteral(source, value) {
    return ["'", '"', '`'].some((quote) => source.includes(`${quote}${value}${quote}`));
}

function collectSourceText() {
    const parts = [];
    for (const root of ['claudeville/src', 'claudeville/services']) {
        const abs = join(repoRoot, root);
        if (!existsSync(abs)) continue;
        for (const file of walkJs(abs)) {
            try {
                parts.push(readFileSync(file, 'utf8'));
            } catch { /* unreadable files do not produce references */ }
        }
    }
    return parts.join('\n');
}

function walkJs(dir, files = []) {
    for (const name of readdirSync(dir)) {
        const abs = join(dir, name);
        if (statSync(abs).isDirectory()) walkJs(abs, files);
        else if (/\.m?js$/.test(name)) files.push(abs);
    }
    return files;
}

function validateRequiredEquipment(entry, png, cell, rel) {
    const required = requiredEquipmentList(entry);
    if (!required.length) return 0;

    let errors = 0;
    for (const equipment of required) {
        const minPixels = equipment.minPixels ?? REQUIRED_EQUIPMENT_MIN_PIXELS[equipment.kind];
        if (!Number.isFinite(minPixels)) {
            console.error(`INVALID CHARACTER: ${entry.id} has unsupported required_equipment "${equipment.kind}"`);
            errors++;
            continue;
        }

        const missing = [];
        for (let row = 0; row < CHARACTER_ROWS; row++) {
            for (let direction = 0; direction < CHARACTER_DIRECTIONS; direction++) {
                const count = equipmentPixelCount(png, direction, row, cell, equipment.kind);
                if (count < minPixels) missing.push(`${animationRowLabel(row)}:${CHARACTER_DIRECTION_KEYS[direction]}`);
            }
        }
        if (missing.length) {
            const sample = missing.slice(0, 16).join(', ');
            const suffix = missing.length > 16 ? `, ... +${missing.length - 16} more` : '';
            console.error(`INVALID CHARACTER: ${rel} required_equipment "${equipment.kind}" is missing or too faint in ${sample}${suffix}`);
            errors++;
        }
    }
    return errors;
}

function requiredEquipmentList(entry) {
    const raw = entry.required_equipment ?? entry.requiredEquipment;
    if (!raw) return [];

    const values = Array.isArray(raw) ? raw : [raw];
    const result = [];
    for (const value of values) {
        if (typeof value === 'string') {
            result.push({ kind: normalizeEquipmentKind(value) });
            continue;
        }
        if (!value || typeof value !== 'object') continue;
        const kind = normalizeEquipmentKind(value.kind || value.type || value.name);
        if (!kind) continue;
        const minPixels = Number(value.min_pixels ?? value.minPixels);
        result.push({
            kind,
            minPixels: Number.isFinite(minPixels) && minPixels > 0 ? minPixels : undefined,
        });
    }
    return result;
}

function normalizeEquipmentKind(kind) {
    const normalized = String(kind || '').trim().toLowerCase().replace(/[-_\s]+/g, '');
    const aliases = {
        dagger: 'dagger',
        multitool: 'multitool',
        sword: 'sword',
        greatsword: 'greatsword',
        wrench: 'wrench',
        polearm: 'polearm',
        shield: 'shield',
        swordshield: 'swordShield',
    };
    return aliases[normalized] || normalized;
}

function equipmentPixelCount(png, direction, row, cell, kind) {
    const x0 = direction * cell;
    const y0 = row * cell;
    const bbox = alphaBounds(png, x0, y0, cell);
    if (!bbox) return 0;

    const contentWidth = bbox.maxX - bbox.minX + 1;
    const contentHeight = bbox.maxY - bbox.minY + 1;
    const centerX = (bbox.minX + bbox.maxX) / 2;
    const coreHalfWidth = Math.max(10, contentWidth * 0.23);
    const coreTop = bbox.minY + contentHeight * 0.18;
    const coreBottom = bbox.minY + contentHeight * 0.88;

    let count = 0;
    for (let y = bbox.minY; y <= bbox.maxY; y++) {
        for (let x = bbox.minX; x <= bbox.maxX; x++) {
            const absoluteX = x0 + x;
            const absoluteY = y0 + y;
            const p = (png.width * absoluteY + absoluteX) * 4;
            const a = png.data[p + 3];
            if (a <= ALPHA_THRESHOLD) continue;

            const inBodyCore = Math.abs(x - centerX) <= coreHalfWidth && y >= coreTop && y <= coreBottom;
            if (inBodyCore && kind !== 'shield' && kind !== 'swordShield') continue;

            const r = png.data[p];
            const g = png.data[p + 1];
            const b = png.data[p + 2];
            if (isEquipmentPixel(kind, r, g, b, a)) count++;
        }
    }
    return count;
}

function isEquipmentPixel(kind, r, g, b, a) {
    if (a <= ALPHA_THRESHOLD) return false;
    const spread = Math.max(r, g, b) - Math.min(r, g, b);
    const brightSteel = r > 172 && g > 172 && b > 156 && spread < 96;
    const coolSteel = r > 92 && g > 112 && b > 128 && b >= r && spread < 110;
    const cyanRune = r < 135 && g > 135 && b > 145 && Math.abs(g - b) < 72;
    const goldFitting = r > 158 && g > 98 && g < 205 && b < 112;
    const darkShaft = r > 36 && r < 132 && g > 24 && g < 112 && b < 96;
    const shieldFace = r > 70 && g > 82 && b > 86 && spread < 88;

    if (kind === 'dagger' || kind === 'multitool' || kind === 'sword' || kind === 'greatsword') {
        return brightSteel || coolSteel || cyanRune || goldFitting;
    }
    if (kind === 'wrench') {
        return coolSteel || cyanRune || goldFitting || darkShaft;
    }
    if (kind === 'polearm') {
        return brightSteel || coolSteel || cyanRune || goldFitting || darkShaft;
    }
    if (kind === 'shield') {
        return shieldFace || goldFitting || cyanRune;
    }
    if (kind === 'swordShield') {
        return brightSteel || coolSteel || cyanRune || goldFitting || shieldFace;
    }
    return false;
}

function animationRowLabel(row) {
    return row < CHARACTER_WALK_FRAMES
        ? `walk${row}`
        : `idle${row - CHARACTER_WALK_FRAMES}`;
}

function hasRealWalkMotion(png, cell) {
    if (png.width < CHARACTER_DIRECTIONS * cell || png.height < CHARACTER_WALK_FRAMES * cell) return false;

    let strongestDelta = 0;
    for (let direction = 0; direction < CHARACTER_DIRECTIONS; direction++) {
        const baseline = normalizedLowerBodyMask(png, direction, 0, cell);
        if (!baseline) continue;
        for (let frame = 1; frame < CHARACTER_WALK_FRAMES; frame++) {
            const candidate = normalizedLowerBodyMask(png, direction, frame, cell);
            if (!candidate) continue;
            strongestDelta = Math.max(strongestDelta, symmetricDeltaSize(baseline, candidate));
            if (strongestDelta >= MIN_NORMALIZED_WALK_DELTA) return true;
        }
    }
    return false;
}

function normalizedLowerBodyMask(png, direction, frame, cell) {
    const x0 = direction * cell;
    const y0 = frame * cell;
    const bbox = alphaBounds(png, x0, y0, cell);
    if (!bbox) return null;

    const lowerStart = bbox.minY + Math.floor((bbox.maxY - bbox.minY) * 0.56);
    const points = new Set();
    for (let y = lowerStart; y <= bbox.maxY; y++) {
        for (let x = bbox.minX; x <= bbox.maxX; x++) {
            if (alphaAt(png, x0 + x, y0 + y) <= ALPHA_THRESHOLD) continue;
            points.add(`${x - bbox.minX},${y - bbox.minY}`);
        }
    }
    return points;
}

function alphaBounds(png, x0, y0, cell) {
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -1;
    let maxY = -1;

    for (let y = 0; y < cell; y++) {
        for (let x = 0; x < cell; x++) {
            if (alphaAt(png, x0 + x, y0 + y) <= ALPHA_THRESHOLD) continue;
            if (x < minX) minX = x;
            if (y < minY) minY = y;
            if (x > maxX) maxX = x;
            if (y > maxY) maxY = y;
        }
    }

    if (maxX < 0 || maxY < 0) return null;
    return { minX, minY, maxX, maxY };
}

function alphaAt(png, x, y) {
    if (x < 0 || y < 0 || x >= png.width || y >= png.height) return 0;
    return png.data[(png.width * y + x) * 4 + 3];
}

function symmetricDeltaSize(a, b) {
    let delta = 0;
    for (const point of a) {
        if (!b.has(point)) delta++;
    }
    for (const point of b) {
        if (!a.has(point)) delta++;
    }
    return delta;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
