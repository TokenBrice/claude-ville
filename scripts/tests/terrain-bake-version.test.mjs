import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { BuildingSprite } from '../../claudeville/src/presentation/character-mode/BuildingSprite.js';
import { TERRAIN_BAKE_ALGORITHM_VERSION } from '../../claudeville/src/presentation/character-mode/TerrainArtifactStore.js';
import { terrainSceneBuild } from '../../claudeville/src/presentation/character-mode/TerrainSceneBuild.js';
import { tokenizeJavaScript } from '../smoke/support/js-tokens.mjs';

// Saved terrain is keyed on config, assets and TERRAIN_BAKE_ALGORITHM_VERSION,
// never on the bake's own code. This is the code the recorded version stands
// for: the failure message below prints the line to put here.
const RECORDED = { version: 'visual-terrain-v3.8', digest: 'a0ce3af41fd2ddee' };

// Config modules are left out: their values are already in the key.
const BAKE_MODULES = [
    'GroundBake', 'CoastBake', 'TerrainTileset', 'TerraceWallPattern', 'SurfaceProjection', 'GroundWeatherField', 'FrostMelt',
    'LimestoneShore', 'WorldPixelStamp', 'HighlandMasonry', 'CivicMasonry', 'TidalQuarter', 'QuarryCoast', 'CoastalGardens',
    'PropWinter', 'OffshoreScenery', 'VillageWall', 'HarborLayout', 'FoliageRenderer',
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

function bakeDigest() {
    const hash = createHash('sha256');
    for (const name of BAKE_MODULES) {
        hash.update(code(readFileSync(new URL(`../../claudeville/src/presentation/character-mode/${name}.js`, import.meta.url), 'utf8')));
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
        `Watched: ${BAKE_MODULES.join(', ')}, TerrainSceneBuild._terrainSurfaceSteps and BuildingSprite.drawGroundFoundations.`,
    ].join('\n'));
});

test('the bake digest ignores comments and layout but not a changed number', () => {
    assert.equal(code('const deep = [1, 2]; // sea'), code('/* sea */ const deep =\n    [1, 2];'));
    assert.notEqual(code('const deep = [1, 2];'), code('const deep = [1, 3];'));
});
