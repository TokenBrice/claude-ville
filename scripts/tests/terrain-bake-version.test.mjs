import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { BuildingSprite } from '../../claudeville/src/presentation/character-mode/BuildingSprite.js';
import { castLightingFor, structureCast, sundialShadeFor, treeCast } from '../../claudeville/src/presentation/character-mode/RakingLight.js';
import { paintRoofWeather, roofWeatherMap } from '../../claudeville/src/presentation/character-mode/RoofWeather.js';
import { SHADE_MASSING_REVISION, buildShadeFieldFor } from '../../claudeville/src/presentation/character-mode/ShadeField.js';
import { TERRAIN_BAKE_ALGORITHM_VERSION } from '../../claudeville/src/presentation/character-mode/TerrainArtifactStore.js';
import { terrainSceneBuild } from '../../claudeville/src/presentation/character-mode/TerrainSceneBuild.js';
import { tokenizeJavaScript } from '../smoke/support/js-tokens.mjs';

// Saved terrain is keyed on config, assets and TERRAIN_BAKE_ALGORITHM_VERSION,
// never on the bake's own code. This is the code the recorded version stands
// for: the failure message below prints the line to put here.
const RECORDED = { version: 'visual-terrain-v3.8', digest: 'c4d014ab6e46255b' };

// Config modules are left out: their values are already in the key.
const BAKE_MODULES = [
    'GroundBake', 'CoastBake', 'TerrainTileset', 'TerraceWallPattern', 'SurfaceProjection', 'GroundWeatherField', 'FrostMelt',
    'LimestoneShore', 'WorldPixelStamp', 'HighlandMasonry', 'CivicMasonry', 'TidalQuarter', 'QuarryCoast', 'CoastalGardens',
    'PropWinter', 'OffshoreScenery', 'VillageWall', 'HarborLayout', 'FoliageRenderer',
    'Projection', 'FoundationMaterials', 'RoofSnowBake',
];

// Local character-mode imports of BAKE_MODULES that are intentionally NOT
// hashed whole: either runtime-only helpers (not affecting baked pixels) or
// large runtime modules whose specific bake-time functions are hashed below.
const NON_BAKE_IMPORTS = new Set([
    // Runtime-only helpers (budgets, grading, live wind/state, drawables, lamps).
    'BuildingVisualRegistry',
    'CanvasBudget',
    'CanvasGrade',
    'EmitterCuts',
    'GradeEvaluator',
    'GroundState',
    'LamplighterRound',
    'LightSourceRegistry',
    'LookStrengths',
    'MaterialRegistry',
    'Postcard',
    'SpriteRenderer',
    'StaticPropDrawables',
    'Wind',
    'gpu/GpuFrameState',
    'gpu/GpuWorldPolicy',
    // Large runtime modules: only their bake-time functions are hashed below.
    'RakingLight',
    'RoofWeather',
    'ShadeField',
]);

// Specific bake-time functions/constants from large runtime modules so edits
// to unrelated runtime code never trigger spurious terrain cache wipes.
const BAKE_FUNCTIONS = [
    ['RakingLight.castLightingFor', castLightingFor],
    ['RakingLight.structureCast', structureCast],
    ['RakingLight.sundialShadeFor', sundialShadeFor],
    ['RakingLight.treeCast', treeCast],
    ['RoofWeather.roofWeatherMap', roofWeatherMap],
    ['RoofWeather.paintRoofWeather', paintRoofWeather],
    ['ShadeField.SHADE_MASSING_REVISION', SHADE_MASSING_REVISION],
    ['ShadeField.buildShadeFieldFor', buildShadeFieldFor],
];

// The code alone, so comments and layout never count as a change.
const code = source => tokenizeJavaScript(source).map(token => source.slice(token.start, token.end)).join(' ');

// TerrainSceneBuild and BuildingSprite mostly do other work: only the method
// that paints into the bake counts, with the methods it calls.
function methodCode(owner, first) {
    const names = new Set([first]);
    for (const name of names) {
        for (const [, called] of String(owner[name]).matchAll(/\bthis\.(_\w+)\(/g)) {
            if (called in owner) names.add(called);
        }
    }
    return [...names].map(name => code(String(owner[name]))).join('\n');
}

function localCharacterModeImports(source) {
    const tokens = tokenizeJavaScript(source);
    const imports = [];
    for (let i = 0; i < tokens.length - 1; i++) {
        const word = source.slice(tokens[i].start, tokens[i].end);
        if (word !== 'from' && word !== 'import') continue;
        const next = source.slice(tokens[i + 1].start, tokens[i + 1].end);
        if (!/^['"]\.\/.+\.js['"]$/.test(next)) continue;
        imports.push(next.slice(3, -4));
    }
    return imports;
}

function bakeDigest() {
    const hash = createHash('sha256');
    for (const name of BAKE_MODULES) {
        hash.update(code(readFileSync(new URL(`../../claudeville/src/presentation/character-mode/${name}.js`, import.meta.url), 'utf8')));
    }
    for (const [label, fn] of BAKE_FUNCTIONS) {
        hash.update(label);
        hash.update(code(String(fn)));
    }
    hash.update(methodCode(terrainSceneBuild, '_terrainSurfaceSteps'));
    hash.update(methodCode(BuildingSprite.prototype, 'drawGroundFoundations'));
    return hash.digest('hex').slice(0, 16);
}

test('terrain bake code and TERRAIN_BAKE_ALGORITHM_VERSION change together', () => {
    const current = { version: TERRAIN_BAKE_ALGORITHM_VERSION, digest: bakeDigest() };
    assert.deepEqual(current, RECORDED, [
        'The terrain bake code (or its version) changed since the pair was recorded.',
        '1. If any baked pixel can change, bump TERRAIN_BAKE_ALGORITHM_VERSION in TerrainArtifactStore.js.',
        '   Without the bump, browsers keep showing the terrain they saved before the change.',
        '2. Either way, record the pair in scripts/tests/terrain-bake-version.test.mjs:',
        `   const RECORDED = { version: '${current.version}', digest: '${current.digest}' };`,
        `Watched: ${BAKE_MODULES.join(', ')}, ${BAKE_FUNCTIONS.map(([name]) => name).join(', ')}, TerrainSceneBuild._terrainSurfaceSteps and BuildingSprite.drawGroundFoundations.`,
    ].join('\n'));
});

test('every local character-mode import of a bake module is either hashed or allowlisted', () => {
    const hashed = new Set(BAKE_MODULES);
    const seenNonBake = new Set();
    const unguarded = [];
    for (const name of BAKE_MODULES) {
        const source = readFileSync(new URL(`../../claudeville/src/presentation/character-mode/${name}.js`, import.meta.url), 'utf8');
        for (const target of localCharacterModeImports(source)) {
            if (hashed.has(target)) continue;
            if (NON_BAKE_IMPORTS.has(target)) {
                seenNonBake.add(target);
                continue;
            }
            unguarded.push(`${name}.js -> ./${target}.js`);
        }
    }
    assert.deepEqual(unguarded, [], 'Add new bake-affecting modules to BAKE_MODULES or document runtime-only imports in NON_BAKE_IMPORTS');
    const stale = [...NON_BAKE_IMPORTS].filter(name => !seenNonBake.has(name));
    assert.deepEqual(stale, [], 'Remove unused entries from NON_BAKE_IMPORTS');
});

test('the bake digest ignores comments and layout but not a changed number', () => {
    assert.equal(code('const deep = [1, 2]; // sea'), code('/* sea */ const deep =\n    [1, 2];'));
    assert.notEqual(code('const deep = [1, 2];'), code('const deep = [1, 3];'));
});
