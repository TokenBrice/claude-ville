import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { BuildingSprite } from '../../claudeville/src/presentation/character-mode/BuildingSprite.js';
import { IsometricRenderer } from '../../claudeville/src/presentation/character-mode/IsometricRenderer.js';
import { SHADE_MASSING_REVISION } from '../../claudeville/src/presentation/character-mode/ShadeField.js';
import { TERRAIN_BAKE_ALGORITHM_VERSION } from '../../claudeville/src/presentation/character-mode/TerrainArtifactStore.js';
import { tokenizeJavaScript } from '../smoke/support/js-tokens.mjs';

// Saved terrain is keyed on config, assets and TERRAIN_BAKE_ALGORITHM_VERSION,
// never on the bake's own code. This is the code the recorded version stands
// for: the failure message below prints the line to put here.
const RECORDED = { version: 'visual-terrain-v3.8', digest: '1d87e599aa631193' };

// Config modules are left out: their values are already in the key.
const BAKE_MODULES = [
    'GroundBake', 'GroundInputs', 'GroundDecals', 'GroundWinter', 'CoastBake', 'CoastField', 'SeaContract', 'HarborPlanarMask',
    'TerrainTileset', 'TerraceWallPattern', 'SurfaceProjection', 'GroundWeatherField', 'FrostMelt',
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
    'CoastMood', 'CoastTide', 'OuterOcean',
    'GroundState',
    'LamplighterRound',
    'LightSourceRegistry',
    'LookStrengths',
    'MaterialRegistry',
    'Postcard',
    'SpriteRenderer',
    'StaticPropDrawables',
    'Wind',
    // Large runtime modules: only their bake-time functions are hashed below.
    'EmitterSources',
    'RakingLight',
    'RoofWeather',
    'ShadeField',
]);

// Specific bake-time functions/constants from large runtime modules so edits
// to unrelated runtime code never trigger spurious terrain cache wipes.
const BAKE_FUNCTIONS = {
    EmitterSources: ['emissiveSidecarFor'],
    RakingLight: ['castLightingFor', 'structureCast', 'sundialShadeFor', 'treeCast'],
    RoofWeather: ['roofWeatherMap', 'paintRoofWeather'],
    ShadeField: ['SHADE_MASSING_REVISION', 'buildShadeFieldFor'],
};

const moduleSource = name => readFileSync(new URL(`../../claudeville/src/presentation/character-mode/${name}.js`, import.meta.url), 'utf8');

// These modules use named declarations and semicolon-terminated bindings.
// Keep whole bodies (including nested helpers), and ignore imports and
// property accesses when following references within a module.
function localDeclarations(tokens) {
    const declarations = new Map();
    let depth = 0;
    let start = -1;
    let binding = false;
    let name;
    for (let i = 0; i < tokens.length; i++) {
        const { type, value } = tokens[i];
        if (depth === 0 && start < 0 && type === 'ident' && /^(const|let|var|function|class)$/.test(value)) {
            start = tokens[i - 1]?.value === 'async' ? i - 1 : i;
            binding = value !== 'function' && value !== 'class';
            name = tokens[i + (tokens[i + 1]?.value === '*' ? 2 : 1)];
            assert.equal(name?.type, 'ident', 'Extend the bake guard for unnamed or destructured declarations');
        }
        if (type !== 'punct') continue;
        if (['(', '[', '{'].includes(value)) depth++;
        if ([')', ']', '}'].includes(value)) depth--;
        if (depth || start < 0) continue;
        if (binding && value === ',') {
            declarations.set(name.value, tokens.slice(start, i));
            start = i + 1;
            name = tokens[start];
            assert.equal(name?.type, 'ident', 'Expected a named module binding');
        } else if (value === (binding ? ';' : '}')) {
            declarations.set(name.value, tokens.slice(start, i + 1));
            start = -1;
        }
    }
    assert.equal(start, -1, 'Incomplete bake module declaration');
    return declarations;
}

function bakeClosure(source, roots) {
    const declarations = localDeclarations(tokenizeJavaScript(source));
    const names = new Set(roots);
    for (const name of names) {
        const body = declarations.get(name);
        assert.ok(body, `Missing bake declaration: ${name}`);
        for (const token of body) {
            if (token.type === 'ident' && declarations.has(token.value)) names.add(token.value);
        }
    }
    return [...names].sort().map(name => declarations.get(name)
        .map(token => source.slice(token.start, token.end)).join(' ')).join('\n');
}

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

// Reuse the unchanged prefix across the in-memory mutation checks.
const wholeModules = createHash('sha256');
for (const name of BAKE_MODULES) wholeModules.update(code(moduleSource(name)));

function bakeDigest(overrides = {}) {
    const hash = wholeModules.copy();
    // The computed stamp also covers imported massing data.
    hash.update(SHADE_MASSING_REVISION);
    for (const [name, roots] of Object.entries(BAKE_FUNCTIONS)) {
        hash.update(name);
        hash.update(bakeClosure(overrides[name] ?? moduleSource(name), roots));
    }
    // Follow installed delegates and renderer-owned helpers on the same prototype.
    hash.update(methodCode(overrides.IsometricRenderer ?? IsometricRenderer.prototype, '_terrainSurfaceSteps'));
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
        `Watched: ${BAKE_MODULES.join(', ')}, ${Object.keys(BAKE_FUNCTIONS).join(', ')}, TerrainSceneBuild._terrainSurfaceSteps and BuildingSprite.drawGroundFoundations.`,
    ].join('\n'));
});

test('every local character-mode import of a bake module is either hashed or allowlisted', () => {
    const hashed = new Set(BAKE_MODULES);
    const seenNonBake = new Set();
    const unguarded = [];
    for (const name of BAKE_MODULES) {
        const source = moduleSource(name);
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

test('bake closure follows generators, classes and cyclic references without pulling in property names', () => {
    const source = `
        const unused = 42;
        let depth = 3;
        var step = () => depth;
        class Layer { paint(ctx) { ctx.unused(step()); return entries(); } }
        function* entries() { yield new Layer(); }
        export function bake() { return entries(); }
    `;
    const closure = bakeClosure(source, ['bake']);
    assert.match(closure, /let depth = 3/);
    assert.match(closure, /class Layer/);
    assert.doesNotMatch(closure, /const unused/);
});

test('bake digest follows _parseTileKey from the installed terrain surface methods', () => {
    const renderer = Object.create(IsometricRenderer.prototype);
    renderer._parseTileKey = function _parseTileKey() { return null; };
    assert.notEqual(bakeDigest({ IsometricRenderer: renderer }), bakeDigest());
});

test('bake digest follows local helpers and constants while excluding runtime-only edits', () => {
    const before = bakeDigest();
    const mutated = (name, from, to) => {
        const source = moduleSource(name);
        const replacement = source.replace(from, to);
        assert.notEqual(replacement, source, `Missing mutation target in ${name}: ${from}`);
        return bakeDigest({ [name]: replacement });
    };
    assert.notEqual(mutated('EmitterSources', "return sidecarFor(assets, id, 'emissive');", "return sidecarFor(assets, id, 'emissive-v2');"), before);
    assert.notEqual(mutated('EmitterSources', 'const key = `${channel}|${id}`;', 'const key = `${channel}:${id}`;'), before);
    assert.notEqual(mutated('RoofWeather', 'COURSE_DEPTH = Object.freeze([0', 'COURSE_DEPTH = Object.freeze([1'), before);
    assert.notEqual(mutated('RoofWeather', 'INK_VALUE = 72', 'INK_VALUE = 73'), before);
    assert.notEqual(mutated('RakingLight', 'ROW = 2;', 'ROW = 3;'), before);
    assert.notEqual(mutated('ShadeField', 'function gatherCasters(renderer, previous = null) {',
        'function gatherCasters(renderer, previous = null) { return null;'), before);
    assert.equal(mutated('EmitterSources', 'export function releaseEmitterSources() {', 'export function releaseEmitterSources() { return;'), before);
    assert.equal(mutated('RoofWeather', 'release() {', 'release() { return;'), before);
    assert.equal(mutated('RakingLight', 'function drawSunLift(ctx) {', 'function drawSunLift(ctx) { return;'), before);
    assert.equal(mutated('RakingLight', 'function releaseFrameShade(renderer) {', 'function releaseFrameShade(renderer) { return;'), before);
    assert.equal(mutated('ShadeField', 'function releaseShadeField(renderer) {', 'function releaseShadeField(renderer) { return;'), before);
});
