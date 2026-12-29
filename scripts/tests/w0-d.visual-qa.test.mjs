import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { PNG } from 'pngjs';
import { makeTempDir } from './support/tmp.mjs';
import { isAttentionStatus, resolveAgentStatus, TurnState } from '../../claudeville/src/domain/services/StatusResolver.js';
import { AgentSprite } from '../../claudeville/src/presentation/character-mode/AgentSprite.js';
import { layoutAttentionPlates } from '../../claudeville/src/presentation/character-mode/AttentionPlates.js';
import { overlaySlotPlanner } from '../../claudeville/src/presentation/character-mode/OverlaySlotPlanner.js';
import {
    DEFAULT_BUDGET_PATH,
    GROUND_SATURATION_BY_SEASON,
    computeTavernGrainBenchmark,
    evaluateGate,
    loadArtBudget,
    measureGrainDensity,
    measureWangEdgeContinuity,
    runArtAnalysis,
    updateBudgetMonotonic,
    validateSurfaceSidecar,
} from '../sprites/art-analyze.mjs';
import {
    REGION_CLASS,
    SHADER_TAG,
    bucketAttributionDiffs,
    buildAttributionGlslSources,
    buildAttributionWgslSource,
    classifyRecordRegion,
    decodeAttributionBuffer,
    decodeAttributionWord,
    encodeAttributionWord,
    packRgba8Attribution,
    unpackRgba8Attribution,
} from '../visual/attribution.mjs';
import {
    GREEN_SWATCH_RGB,
    acceptVisualCase,
    analyzeFrameReadback,
    captureCaseId,
    mergeManifestCases,
    observeVisualStructure,
    parseArgs as captureArgs,
    evaluateCaptureFenceState,
    resolveRecordFlags,
    writeCaseAttribution,
} from '../visual/capture.mjs';
import {
    DEFAULT_TELEMETRY_CAPS,
    REQUIRED_GOLDEN_CASES,
    JND_DELTA_E,
    comparePngBuffers,
    evaluateVerdict,
    extractTelemetryBudgets,
    oklabDeltaEJnd,
    runVisualGate,
} from '../visual/compare.mjs';
import {
    generateVisualBoard,
    scaleNearestPng,
} from '../visual/board.mjs';
import {
    applyStrictAttributionPolicy,
    caseVerdict,
    summarizeParityAttribution,
} from '../smoke/webgpu-parity.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

function makePng(width, height, fillFn) {
    const png = new PNG({ width, height });
    for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
            const [r, g, b, a = 255] = fillFn(x, y);
            const i = (y * width + x) * 4;
            png.data[i] = r;
            png.data[i + 1] = g;
            png.data[i + 2] = b;
            png.data[i + 3] = a;
        }
    }
    return png;
}

// ---------------------------------------------------------------------------
// 1. Medium Contract doc & docs/README.md registration
// ---------------------------------------------------------------------------

test('docs/medium-contract.md contains all 9 rules, irregularity note, and art:gate checks', () => {
    const contractPath = path.join(ROOT, 'docs', 'medium-contract.md');
    assert.equal(existsSync(contractPath), true);
    const body = readFileSync(contractPath, 'utf8');
    for (const heading of [
        '1. **One grid.** ★',
        '2. **Stepped colour.** ★',
        '3. **The brightest-thing rule.** ★',
        '4. **Ink.**',
        '5. **Mass.**',
        '6. **Units, not noise.** ★',
        '7. **Ground contact.**',
        '8. **Water contact.** ★',
        '9. **Light by face, time by palette.**',
    ]) {
        assert.ok(body.includes(heading), `missing rule heading: ${heading}`);
    }
    assert.ok(body.includes('A metronome is a defect.'));
    assert.ok(body.includes('`art:gate` checks for the ★ rules:'));
    assert.ok(body.includes('Enforced today by `npm run art:gate`'));

    const docsIndex = readFileSync(path.join(ROOT, 'docs', 'README.md'), 'utf8');
    assert.ok(docsIndex.includes('docs/medium-contract.md'), 'docs/README.md should register docs/medium-contract.md');
});

// ---------------------------------------------------------------------------
// 2. Ratcheted art:gate & art-budget.json
// ---------------------------------------------------------------------------

test('art-budget.json locks X-7 seasonal saturation bands, calibrated Tavern grain benchmark, and requires feet audit by default', () => {
    const budget = loadArtBudget(DEFAULT_BUDGET_PATH);
    assert.equal(budget.schemaVersion, 1);
    assert.deepEqual(budget.groundSaturationBySeason, {
        spring: [0.48, 0.56],
        summer: [0.45, 0.50],
        autumn: [0.40, 0.50],
        winter: [0.22, 0.36],
    });
    assert.deepEqual(GROUND_SATURATION_BY_SEASON.spring, { min: 0.48, max: 0.56 });
    assert.deepEqual(GROUND_SATURATION_BY_SEASON.summer, { min: 0.45, max: 0.50 });
    assert.deepEqual(GROUND_SATURATION_BY_SEASON.autumn, { min: 0.40, max: 0.50 });
    assert.deepEqual(GROUND_SATURATION_BY_SEASON.winter, { min: 0.22, max: 0.36 });
    assert.deepEqual(budget.globalRules.mediumContractGrainRatioBand, [0.70, 1.30]);
    assert.ok(budget.tavernGrainBenchmark, 'art-budget.json must record tavernGrainBenchmark');
    assert.ok(
        budget.tavernGrainBenchmark.densityPer32x32 >= 300 && budget.tavernGrainBenchmark.densityPer32x32 <= 490,
        `Tavern grain benchmark ${budget.tavernGrainBenchmark.densityPer32x32} should sit in [300, 490] per 1024 px`,
    );

    const run = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'sprites', 'art-analyze.mjs'), '--gate', '--ids=agent.claude.fable', '--no-feet-audit'], {
        cwd: ROOT,
        encoding: 'utf8',
    });
    assert.equal(run.status, 0, `expected art:gate exit 0, got ${run.status}\nstdout: ${run.stdout}\nstderr: ${run.stderr}`);
    assert.match(run.stdout, /Portraits checked individually: [1-9]\d*/);
    assert.doesNotMatch(run.stdout, /Feet audit/);
    assert.equal(budget.globalRules.feetAuditRequired, true);
    const feetAudit = { failingGroupsByCharacter: { 'agent.claude.fable': ['run'] } };
    const result = evaluateGate([], { feetAudit }, budget);
    assert.equal(result.pass, false);
    assert.deepEqual(result.violations.map(v => v.rule), ['feetAudit']);
    assert.ok(Object.values(budget.legacyAllowlist).every(row => !row.legacyFeetAuditGroups));
    assert.match(run.stdout, /\[art:gate\] PASS/);
});

test('art:gate fails on synthetic over-budget asset and CLI fails when budget cap is regressed', () => {
    const budget = loadArtBudget(DEFAULT_BUDGET_PATH);

    // Pure evaluateGate check: new un-allowlisted prop violating colours, semiAlpha, tierA, and grainRatio
    const syntheticAsset = {
        id: 'prop.syntheticBadNewAsset',
        class: 'props',
        files: ['props/prop.syntheticBadNewAsset.png'],
        visiblePixels: 1000,
        colours: 120,          // cap is 48 for new props
        semiAlpha: 0.05,       // cap is 0.002
        saturation: 0.4,
        tierA: 0.25,           // cap is 0.05
        tierAExempt: 0,
        offRamp: null,
        edgeContinuity: null,
        grainDensity: 1500,
        grainRatio: 1.9,       // band is [0.70, 1.30]
        surfaceIssues: [],
        terrain: null,
        scaleIssues: [],
        missing: [],
        errors: [],
        flags: ['semi-alpha', 'tier-a'],
    };
    const gate = evaluateGate([syntheticAsset], { seasonalRamps: [], canopyRemaps: [] }, budget);
    assert.equal(gate.pass, false);
    const rulesHit = new Set(gate.violations.map((v) => v.rule));
    assert.ok(rulesHit.has('maxColours'));
    assert.ok(rulesHit.has('maxSemiAlpha'));
    assert.ok(rulesHit.has('maxTierA'));
    assert.ok(rulesHit.has('grainRatio'));

    // Real CLI invocation against a tightened temp budget where agent.claude.opus exceeds its cap
    const tmpDir = makeTempDir('cv-w0d-budget-');
    try {
        const tightBudget = JSON.parse(JSON.stringify(budget));
        tightBudget.globalRules.maxColoursNewAsset.characters = 10;
        delete tightBudget.legacyAllowlist['agent.claude.opus'];
        const tightPath = path.join(tmpDir, 'tight-budget.json');
        writeFileSync(tightPath, JSON.stringify(tightBudget, null, 2));

        const run = spawnSync(
            process.execPath,
            [path.join(ROOT, 'scripts', 'sprites', 'art-analyze.mjs'), '--gate', '--no-feet-audit', '--ids=agent.claude.opus', `--budget=${tightPath}`],
            { cwd: ROOT, encoding: 'utf8' },
        );
        assert.equal(run.status, 1, 'CLI --gate must exit 1 on cap regression');
        assert.match(run.stderr, /agent\.claude\.opus \[maxColours\]/);
    } finally {
        rmSync(tmpDir, { recursive: true, force: true });
    }
});

test('calibrated OKLab grain detector rejects synthetic high-frequency noisy PNG (>1.30x Tavern) and feet-audit violations fail gate', () => {
    const budget = loadArtBudget(DEFAULT_BUDGET_PATH);
    const tavernGrain = computeTavernGrainBenchmark();
    assert.ok(Number.isFinite(tavernGrain) && tavernGrain >= 300 && tavernGrain <= 490);

    // High-frequency 1px checkerboard noise fixture must cleanly exceed 1.30x Tavern!
    const noisyPng = makePng(32, 32, (x, y) => (((x + y) & 1) === 0 ? [55, 75, 45, 255] : [175, 195, 145, 255]));
    const noisyGrain = measureGrainDensity(noisyPng);
    const noisyRatio = noisyGrain.densityPer32x32 / tavernGrain;
    assert.ok(noisyRatio > 1.30, `expected noisy PNG grain ratio > 1.30, got ${noisyRatio}`);

    const noisyAsset = {
        id: 'prop.syntheticNoisyChecker',
        class: 'props',
        files: ['props/prop.syntheticNoisyChecker.png'],
        visiblePixels: 1024,
        colours: 2,
        semiAlpha: 0,
        saturation: 0.35,
        tierA: 0,
        tierAExempt: 0,
        offRamp: null,
        edgeContinuity: null,
        grainDensity: noisyGrain.densityPer32x32,
        grainRatio: noisyRatio,
        surfaceIssues: [],
        terrain: null,
        scaleIssues: [],
        missing: [],
        errors: [],
        flags: [],
    };
    const gateNoisy = evaluateGate([noisyAsset], { seasonalRamps: [], canopyRemaps: [] }, budget);
    assert.equal(gateNoisy.pass, false);
    assert.ok(gateNoisy.violations.some((v) => v.id === 'prop.syntheticNoisyChecker' && v.rule === 'grainRatio'));

    // Unallowlisted failing character strip in feet-audit fails the gate
    const gateFeet = evaluateGate([], {
        seasonalRamps: [],
        canopyRemaps: [],
        feetAudit: {
            skipped: false,
            exitCode: 1,
            parseError: false,
            failingGroupsByCharacter: { 'agent.synthetic.bad': ['strike'] },
            detailsByCharacter: { 'agent.synthetic.bad': [{ group: 'strike', summary: 'strike: e#0(dx+5,dy0)' }] },
        },
    }, budget);
    assert.equal(gateFeet.pass, false);
    assert.ok(gateFeet.violations.some((v) => v.id === 'agent.synthetic.bad' && v.rule === 'feetAudit'));
});

test('updateBudgetMonotonic tightens cleanly and refuses loosening caps, ground saturation bands, or feet audit groups unless allowLoosen is set', () => {
    const baseBudget = {
        schemaVersion: 1,
        globalRules: {
            maxColoursNewAsset: { characters: 64, props: 48 },
            maxSemiAlphaOutsideAtmosphere: 0.002,
            maxTierAOutsideExempt: 0.05,
            terrainMinOnRampShare: 0.97,
            terrainMinEdgeContinuity: 0.99,
            mediumContractGrainRatioBand: [0.70, 1.30],
        },
        groundSaturationBySeason: { spring: [0.48, 0.56], summer: [0.45, 0.50], autumn: [0.40, 0.50], winter: [0.22, 0.36] },
        legacyAllowlist: {
            'agent.test': { maxColours: 300, maxTierA: 0.15, legacyFeetAuditGroups: ['read', 'wait'], reason: 'legacy' },
        },
        legacyPooledGroundSaturationBand: {
            summer: [0.45, 0.5059],
        },
    };

    const improved = [{
        id: 'agent.test',
        class: 'characters',
        colours: 200,
        semiAlpha: 0,
        tierA: 0.02, // now under global 0.05 -> maxTierA should be removed!
        offRamp: null,
        edgeContinuity: null,
        grainRatio: null,
        terrain: null,
    }];
    const tightSummary = {
        ground: { medianSaturation: 0.502 },
        feetAudit: { skipped: false, parseError: false, failingGroupsByCharacter: { 'agent.test': ['wait'] } },
    };
    const tight = updateBudgetMonotonic(baseBudget, improved, tightSummary);
    assert.equal(tight.budget.legacyAllowlist['agent.test'].maxColours, 200);
    assert.equal(tight.budget.legacyAllowlist['agent.test'].maxTierA, undefined);
    assert.deepEqual(tight.budget.legacyAllowlist['agent.test'].legacyFeetAuditGroups, ['wait']);
    assert.deepEqual(tight.budget.legacyPooledGroundSaturationBand.summer, [0.45, 0.502]);
    assert.equal(tight.tightened.length, 4);

    // Widening legacyPooledGroundSaturationBand MUST fail without --allow-loosen
    assert.throws(
        () => updateBudgetMonotonic(baseBudget, improved, { ground: { medianSaturation: 0.54 } }, { allowLoosen: false }),
        /Refusing to loosen art-budget\.json/,
    );
    const widenedAllowed = updateBudgetMonotonic(baseBudget, improved, { ground: { medianSaturation: 0.54 } }, { allowLoosen: true });
    assert.deepEqual(widenedAllowed.budget.legacyPooledGroundSaturationBand.summer, [0.45, 0.54]);

    // Adding a new failing feet-audit group MUST fail without --allow-loosen
    assert.throws(
        () => updateBudgetMonotonic(baseBudget, improved, {
            feetAudit: { skipped: false, parseError: false, failingGroupsByCharacter: { 'agent.test': ['read', 'wait', 'strike'] } },
        }, { allowLoosen: false }),
        /Refusing to loosen art-budget\.json/,
    );

    const regressed = [{
        ...improved[0],
        colours: 350, // > 300 cap
    }];
    assert.throws(
        () => updateBudgetMonotonic(baseBudget, regressed, {}, { allowLoosen: false }),
        /Refusing to loosen art-budget\.json/,
    );
    const allowed = updateBudgetMonotonic(baseBudget, regressed, {}, { allowLoosen: true });
    assert.equal(allowed.budget.legacyAllowlist['agent.test'].maxColours, 350);
});

test('measureGrainDensity, measureWangEdgeContinuity, and validateSurfaceSidecar work on synthetic PNGs', () => {
    const flat = makePng(32, 32, () => [100, 100, 100, 255]);
    const blocks = makePng(32, 32, (x, y) => (((x >> 1) + (y >> 1)) % 2 === 0 ? [20, 20, 20, 255] : [220, 220, 220, 255]));
    const flatGrain = measureGrainDensity(flat);
    const blockGrain = measureGrainDensity(blocks);
    assert.equal(flatGrain.densityPer32x32, 0);
    assert.ok(blockGrain.densityPer32x32 > 500);

    const smoothWang = makePng(64, 64, () => [90, 120, 70, 255]);
    const wangGood = measureWangEdgeContinuity(smoothWang, 0.03);
    assert.equal(wangGood.continuity, 1);

    const brokenWang = makePng(64, 64, (x) => (x % 16 === 0 ? [250, 20, 20, 255] : [90, 120, 70, 255]));
    const wangBad = measureWangEdgeContinuity(brokenWang, 0.03);
    assert.ok(wangBad.continuity < 0.99);

    const albedo = makePng(8, 8, (x, y) => (x >= 2 && x < 6 && y >= 2 && y < 6 ? [120, 110, 100, 255] : [0, 0, 0, 0]));
    const goodSurface = makePng(8, 8, (x, y) => (x >= 2 && x < 6 && y >= 2 && y < 6 ? [16, 0, 32, 0x80] : [0, 0, 0, 0]));
    assert.deepEqual(validateSurfaceSidecar(albedo, goodSurface), []);

    const badSurface = makePng(8, 8, () => [16, 0, 99, 0x80]); // height outside alpha + normal > 63
    const issues = validateSurfaceSidecar(albedo, badSurface);
    assert.equal(issues.length, 2);
});

// ---------------------------------------------------------------------------
// 3. Attribution 32-bit pack/unpack round-trip & diff bucketing
// ---------------------------------------------------------------------------

test('attribution.mjs 32-bit word & RGBA8 pack/unpack round-trips across all regions, tags, layers, and recordIndex', () => {
    const recordIndices = [-1, 0, 1, 7, 1024, 65534];
    const layerBytes = [0, 1, 7, 127, 255];
    const rgbaScratch = new Uint8Array(4);

    for (const recordIndex of recordIndices) {
        for (const regionClass of Object.values(REGION_CLASS)) {
            for (let shaderTag = 0; shaderTag <= 15; shaderTag++) {
                for (const layerByte of layerBytes) {
                    const word = encodeAttributionWord({ recordIndex, regionClass, shaderTag, layerByte });
                    const decoded = decodeAttributionWord(word);
                    assert.equal(decoded.recordIndex, recordIndex);
                    assert.equal(decoded.recordSlot, recordIndex + 1);
                    assert.equal(decoded.regionClass, regionClass);
                    assert.equal(decoded.shaderTag, shaderTag);
                    assert.equal(decoded.layerByte, layerByte);

                    packRgba8Attribution(word, rgbaScratch, 0);
                    const unpacked = unpackRgba8Attribution(rgbaScratch, 0);
                    assert.equal(unpacked, word);
                }
            }
        }
    }

    assert.throws(() => encodeAttributionWord({ recordIndex: 65535 }), RangeError);
    assert.throws(() => encodeAttributionWord({ regionClass: 16 }), RangeError);
    assert.throws(() => encodeAttributionWord({ shaderTag: 16 }), RangeError);
    assert.throws(() => encodeAttributionWord({ layerByte: 256 }), RangeError);

    // Shader helpers & record classifier
    assert.equal(classifyRecordRegion({ id: 'agent:abc:body', layer: 2 }).regionClass, REGION_CLASS.agentBody);
    assert.equal(classifyRecordRegion({ id: 'agent:abc:weaponFront', layer: 5 }).regionClass, REGION_CLASS.agentAttachment);
    assert.equal(classifyRecordRegion({ id: 'building:forge', layer: 1 }).regionClass, REGION_CLASS.buildingWall);
    assert.equal(classifyRecordRegion({ id: 'terrain:0', flags: 2 }).regionClass, REGION_CLASS.reflection);

    const wgsl = buildAttributionWgslSource();
    assert.ok(wgsl.includes('fn vsAttribution') && wgsl.includes('fn fsAttribution') && wgsl.includes('vec4<u32>'));
    const glsl = buildAttributionGlslSources();
    assert.ok(glsl.vertex.includes('#version 300 es') && glsl.fragment.includes('o_attrRgba'));
});

test('attribution.mjs and webgpu-parity.mjs bucket explained vs unclassified >1 LSB pixels accurately', () => {
    const w = 4;
    const h = 4;
    const count = w * h;
    const pixelD = new Uint8Array(count);
    const words = new Uint32Array(count);
    const rimMask = new Uint8Array(count);

    // Pixel 0: openSea cloudCourseEdge with d = 3 -> explained
    pixelD[0] = 3;
    words[0] = encodeAttributionWord({ recordIndex: -1, regionClass: REGION_CLASS.openSea, shaderTag: SHADER_TAG.cloudCourseEdge });
    // Pixel 1: paintedWater waterRipple with d = 2 -> explained
    pixelD[1] = 2;
    words[1] = encodeAttributionWord({ recordIndex: 0, regionClass: REGION_CLASS.paintedWater, shaderTag: SHADER_TAG.waterRipple });
    // Pixel 2: agentBody with rimMask = 1 and d = 4 -> rimOver1
    pixelD[2] = 4;
    rimMask[2] = 1;
    words[2] = encodeAttributionWord({ recordIndex: 1, regionClass: REGION_CLASS.agentBody, shaderTag: 0, layerByte: 2 });
    // Pixel 3: buildingWall with NO shaderTag and d = 5 -> unclassified!
    pixelD[3] = 5;
    words[3] = encodeAttributionWord({ recordIndex: 2, regionClass: REGION_CLASS.buildingWall, shaderTag: 0 });

    const records = [{ id: 'terrain:0' }, { id: 'agent:sonnet:body' }, { id: 'building:forge' }];

    // Verify rgba8 decoding matches r32uint
    const rgba8 = new Uint8Array(count * 4);
    for (let i = 0; i < count; i++) packRgba8Attribution(words[i], rgba8, i * 4);
    assert.deepEqual(decodeAttributionBuffer(rgba8, w, h, 'rgba8'), words);

    const bucketed = bucketAttributionDiffs({ pixelD, attribution: rgba8, attributionFormat: 'rgba8', records, rimMask, width: w, height: h });
    assert.equal(bucketed.over1Total, 4);
    assert.equal(bucketed.rimOver1, 1);
    assert.equal(bucketed.explainedNonRimOver1, 2);
    assert.equal(bucketed.unclassifiedNonRimOver1, 1);
    assert.equal(bucketed.byTag['openSea:cloudCourseEdge'], 1);
    assert.equal(bucketed.byTag['paintedWater:waterRipple'], 1);
    assert.equal(bucketed.byTag['buildingWall:unclassified'], 1);

    const paritySummary = summarizeParityAttribution({
        pixelD,
        attribution: words,
        attributionFormat: 'r32uint',
        records,
        rimMask,
        width: w,
        height: h,
        shareLe1: 0.99995,
        strict: true,
    });
    assert.equal(paritySummary.classifiedNonRimOver1, 2);
    assert.equal(paritySummary.unclassifiedNonRimOver1, 1);
    assert.equal(paritySummary.strictPass, true);

    // Strict attribution MUST fail loudly if attribution buffer is missing/null!
    const targetMissing = { status: 'pass', verdict: 'pass', shareLe1: 0.99999 };
    const missingSummary = applyStrictAttributionPolicy(targetMissing, null, { width: w, height: h, strict: true });
    assert.equal(missingSummary.missingAttribution, true);
    assert.equal(missingSummary.strictPass, false);
    assert.equal(targetMissing.status, 'fail');
    assert.equal(targetMissing.verdict, 'fail');

    // Strict attribution enforces BOTH shareLe1 >= 0.9999 AND unclassifiedNonRimOver1 <= 10
    const targetLowShare = { status: 'pass', verdict: 'pass', shareLe1: 0.9995 };
    applyStrictAttributionPolicy(targetLowShare, { pixelD, attribution: words, format: 'r32uint', records, rimMask }, { width: w, height: h, strict: true });
    assert.equal(targetLowShare.status, 'fail');

    const manyUnclassifiedD = new Uint8Array(count).fill(4);
    const manyUnclassifiedWords = new Uint32Array(count).fill(encodeAttributionWord({ recordIndex: 2, regionClass: REGION_CLASS.buildingWall, shaderTag: 0 }));
    const targetTooManyUnclassified = { status: 'pass', verdict: 'pass', shareLe1: 0.99995 };
    applyStrictAttributionPolicy(targetTooManyUnclassified, { pixelD: manyUnclassifiedD, attribution: manyUnclassifiedWords, format: 'r32uint', records }, { width: w, height: h, strict: true });
    assert.equal(targetTooManyUnclassified.status, 'fail');
    assert.equal(targetTooManyUnclassified.attribution.unclassifiedNonRimOver1, 16);
});

// ---------------------------------------------------------------------------
// 4. Astra's green first-frame guard & strict capture fence
// ---------------------------------------------------------------------------

test('Frontier and standard captures coexist in one manifest, including ad-hoc cases', () => {
    function id(...args) {
        const options = captureArgs(args);
        return captureCaseId(options.scenarios[0], options.sizes[0], options);
    }
    const check = captureArgs(['--out=output/check']);
    assert.deepEqual(check.scenarios.map(item => captureCaseId(item, check.sizes[0], check)), [
        NOON_GOLDEN, NIGHT_GOLDEN, NIGHT_GOLDEN + '-frontier',
        'harbor-blue-1920x1080-webgpu-frontier', 'dense-100-noon-1920x1080-webgpu-frontier',
        'readme-showcase-h15-snow-z1-1920x1080-webgpu-frontier',
    ]);
    assert.equal(captureArgs(['--scenarios=readme-night']).scenarios.length, 1);
    const regular = id();
    const frontier = id('--frontier');
    assert.equal(regular, NOON_GOLDEN);
    assert.equal(frontier, regular + '-frontier');
    assert.equal(mergeManifestCases([{ caseId: regular }], [{ caseId: frontier }]).length, 2);
    assert.equal(id('--frontier', '--case=git-harbor:12:clear:2', '--sizes=1280x720@2'),
        'git-harbor-h12-clear-z2-1280x720dpr2-webgpu-frontier');
    assert.equal(id('--backend=canvas', '--postfx=0'), 'readme-noon-1920x1080-canvas-no-postfx');
});

test('a busy panel cannot qualify a screenshot with an empty world', () => {
    const shot = makePng(100, 100, (x, y) => y < 40 ? [45, 53, 62] : [x, y, 82]);
    assert.ok(analyzeFrameReadback(shot.data, 100, 100).ok);
    const world = { x: 5.5, y: 7, width: 70, height: 33 };
    assert.match(analyzeFrameReadback(shot.data, 100, 100, world).reason, /degenerate/);
    assert.ok(analyzeFrameReadback(shot.data, 100, 100, { ...world, y: 60 }).ok);
});

function visualRenderer(sprites = []) {
    return {
        ...overlaySlotPlanner,
        camera: { zoom: 1, screenToWorld: (x, y) => ({ x, y }), worldToScreen: (x, y) => ({ x, y }) },
        _screenViewport: () => ({ width: 800, height: 600 }),
        _sortedSprites: sprites,
        _attentionLayout: { plates: [], tallies: [] },
        buildingRenderer: { plaqueWorldRects: [] },
    };
}

test('structural observation distinguishes depth overlap, obscured critical actors and label collisions', () => {
    const sprite = (id, x, y) => ({ x, y, agent: { id }, _bodyBox: { left: -10, top: -50, right: 10, bottom: 0 } });
    const subject = sprite('reader', 100, 200);
    const nearer = sprite('nearer', 101, 202);
    const r = visualRenderer([nearer, subject, sprite('outside', -30, 100), { isArrivalPending: () => true }]);
    const observe = () => observeVisualStructure(r, isAttentionStatus);
    const idle = observe();
    assert.equal(idle.bodies, 2);
    assert.equal(idle.intentional.depthOverlapPairs, 1);
    assert.equal(idle.bodyOverlapPairs, 0);
    subject.agent.status = 'waiting_on_user';
    assert.equal(observe().hiddenHeads, 1);
    assert.deepEqual(observe().examples.bodies, [['reader', 'nearer']]);
    nearer._placeY = 215;
    assert.equal(observe().hiddenHeads, 0, 'only the chest is obscured at this placement');
    assert.equal(observe().bodyOverlapPairs, 1);
    nearer._placeY = 250;
    assert.equal(observe().bodyOverlapPairs, 0, 'touching edges do not collide');
    const box = { left: 92, right: 110, top: 150, bottom: 165 };
    r._attentionLayout.plates.push({ ids: ['a', 'b'], rect: box });
    r.buildingRenderer.plaqueWorldRects.push({ type: 'forge', ...box });
    const collision = observe();
    assert.equal(collision.labels, 2, 'one grouped plate and one plaque');
    assert.equal(collision.labelCollisionPairs, 1);
    assert.equal(collision.bodyOverlapPairs, 2);
    assert.equal(collision.hiddenHeads, 1, 'a hidden head counts once across occluders');
    assert.equal(evaluateVerdict({ schemaVersion: 2, structural: collision }).verdict, 'fail');
    r._attentionLayout = null;
    assert.throws(observe, /Missing rendered/);
});

test('head probes respect transparent pixels, depth clips and selected x-ray treatment', () => {
    const roof = { dx: 70, dy: 100, w: 60, h: 100, rowStart: 40, image: {}, clipRanges: [[80, 100]] };
    const actor = {
        x: 100, y: 200, agent: { id: 'actor', status: 'errored' }, _bodyBox: { left: -10, right: 10, top: -50, bottom: 0 },
        _worldOccluders: [roof], spriteCanvas: {}, _poseCell: { canvas: {} },
    };
    const r = visualRenderer([actor]);
    const observe = () => observeVisualStructure(r, isAttentionStatus, null,
        (source, x, y) => source === roof.image && x === 30 && y === 60);
    assert.equal(observe().hiddenHeads, 0, 'depth clip excludes the head column');
    roof.clipRanges = [[80, 101]];
    assert.equal(observe().hiddenHeads, 1);
    roof.dy++;
    assert.equal(observe().hiddenHeads, 0, 'transparent texel');
    roof.dy--;
    actor.selected = true;
    actor.labelPlate = true;
    assert.equal(observe().hiddenHeads, 0);
    assert.equal(observe().intentional.xrayHeads, 1);
});

test('read → wait → selected → resume updates the same actor, pose, plate and structural observation', t => {
    const now = 1_800_000_000_000;
    t.mock.method(Date, 'now', () => now);
    const sprite = new AgentSprite({ id: 'reader', name: 'Reader', currentTool: 'Read', provider: 'claude', model: 'claude-opus-5-5' }, {});
    Object.assign(sprite, {
        x: 400, y: 310, _placeX: 400, _placeY: 310, moving: false, motionScale: 0, _lastBuildingType: 'archive',
        _bodyBox: { left: -12, top: -54, right: 12, bottom: 0 },
        observation: { state: 'fresh', observedAt: now, ageMs: 0 },
    });
    const r = visualRenderer([sprite]);
    const ctx = { save() {}, restore() {}, measureText: text => ({ width: text.length * 7 }) };
    const state = {};
    function frame(waitReason, selected) {
        sprite.selected = sprite.labelPlate = selected;
        sprite.agent.status = resolveAgentStatus({ turnState: TurnState.TOOL_PENDING, pendingTool: 'Read', waitReason }, { now });
        sprite.agent.statusSince = now;
        r._attentionLayout = layoutAttentionPlates(ctx, {
            sprites: [sprite], camera: r.camera, viewport: r._screenViewport(), now, dwellNow: now, state,
        });
        const structural = observeVisualStructure(r, isAttentionStatus);
        assert.equal(evaluateVerdict({ schemaVersion: 2, structural }).verdict, 'pass');
        return [sprite.actionStripGroup(), r._attentionLayout.plates[0]?.compact, structural.labels, structural.criticalBodies];
    }
    assert.deepEqual(frame(null, false), ['read', undefined, 0, 0]);
    assert.deepEqual(frame('approval', false), ['wait', false, 1, 1]);
    assert.deepEqual(frame('approval', true), ['wait', false, 2, 1]);
    assert.deepEqual(frame(null, false), ['read', undefined, 0, 0]);
});

test('capture.mjs catches #416139 green first frames and enforces all capture fence predicates', () => {
    const greenPng = makePng(64, 64, () => [...GREEN_SWATCH_RGB, 255]);
    const greenCheck = analyzeFrameReadback(greenPng.data, 64, 64);
    assert.equal(greenCheck.ok, false);
    assert.match(greenCheck.reason, /#416139/);
    assert.equal(greenCheck.greenFillShare, 1);

    const monoPng = makePng(64, 64, () => [12, 20, 30, 255]);
    const monoCheck = analyzeFrameReadback(monoPng.data, 64, 64);
    assert.equal(monoCheck.ok, false);
    assert.match(monoCheck.reason, /degenerate frame/);

    const richPng = makePng(64, 64, (x, y) => [(x * 4) & 255, (y * 4) & 255, ((x + y) * 2) & 255, 255]);
    const richCheck = analyzeFrameReadback(richPng.data, 64, 64);
    assert.equal(richCheck.ok, true);
    assert.ok(richCheck.distinctInteriorColors >= 4);

    const readyState = {
        worldReadyAttr: true,
        worldStackOpacity: 1,
        firstFrameReason: null,
        revealSnapshotPending: false,
        assetsLoading: false,
        terrainRestaging: false,
        activeBackend: 'webgpu',
        season: 'summer',
        terrainKey: 'v3:summer:clear',
        presentGeneration: 5,
        fallbackFrameCount: 5,
    };
    assert.equal(evaluateCaptureFenceState(readyState, { expectedSeason: 'summer', expectedBackend: 'webgpu', minPresentGeneration: 4 }).ready, true);
    assert.equal(evaluateCaptureFenceState({ ...readyState, worldStackOpacity: 0 }, { minPresentGeneration: 4 }).ready, false);
    assert.equal(evaluateCaptureFenceState({ ...readyState, firstFrameReason: 'boot' }, { minPresentGeneration: 4 }).ready, false);
    assert.equal(evaluateCaptureFenceState({ ...readyState, revealSnapshotPending: true }, { minPresentGeneration: 4 }).ready, false);
    assert.equal(evaluateCaptureFenceState({ ...readyState, assetsLoading: true }, { minPresentGeneration: 4 }).ready, false);
    assert.equal(evaluateCaptureFenceState({ ...readyState, terrainRestaging: true }, { minPresentGeneration: 4 }).ready, false);
    assert.equal(evaluateCaptureFenceState({ ...readyState, season: 'winter' }, { expectedSeason: 'summer', minPresentGeneration: 4 }).ready, false);
    // Strict expectedSeason: null/empty season MUST fail when expectedSeason is specified
    assert.equal(evaluateCaptureFenceState({ ...readyState, season: null }, { expectedSeason: 'winter', minPresentGeneration: 4 }).ready, false);
    assert.equal(evaluateCaptureFenceState({ ...readyState, season: '' }, { expectedSeason: 'winter', minPresentGeneration: 4 }).ready, false);
    // Strict expectedBackend: silent canvas fallback MUST fail when webgpu/webgl is requested
    assert.equal(evaluateCaptureFenceState({ ...readyState, activeBackend: 'canvas' }, { expectedBackend: 'webgpu', minPresentGeneration: 4 }).ready, false);
    assert.equal(evaluateCaptureFenceState({ ...readyState, terrainKey: '' }, { minPresentGeneration: 4 }).ready, false);
    assert.equal(evaluateCaptureFenceState({ ...readyState, presentGeneration: 4 }, { minPresentGeneration: 4 }).ready, false);
    // Fallback frame-count support before Integrator wires presentGeneration
    assert.equal(
        evaluateCaptureFenceState({ ...readyState, presentGeneration: null, fallbackFrameCount: 6 }, { minPresentGeneration: 5 }).ready,
        true,
    );

    // GPU ABI record flag resolution (numeric flags + named boolean fallback)
    assert.equal(resolveRecordFlags({ reflect: true, screenSpace: true }), 2 | 8);
    assert.equal(resolveRecordFlags({ flags: 1, reflect: true, actionMark: true }), 1 | 2 | 512);
});

// ---------------------------------------------------------------------------
// 5. compare.mjs pure-Node OKLab ΔE, SSIM, attribution regions & CI --gate
// ---------------------------------------------------------------------------

test('only desktop WebGPU scales ownership and cached-source caps to 256 MiB', () => {
    const MiB = 1024 * 1024;
    const desktopSourceCap = 256 * MiB - 352 * 1024;
    const telemetry = { gpuDiag: { resources: { totalBytes: 236 * MiB }, cachedTextureBytes: 166 * MiB, maxCachedTextureBytes: desktopSourceCap } };
    const budgets = extractTelemetryBudgets({ backend: 'webgpu', telemetry });
    assert.equal(budgets.gpuOwnedCap, 256 * MiB);
    assert.equal(budgets.cachedSourceBytes, 166 * MiB);
    assert.equal(budgets.cachedSourceCap, desktopSourceCap);
    assert.equal(evaluateVerdict({ backend: 'webgpu', telemetryBudgets: budgets }).verdict, 'pass');
    for (const meta of [{}, { backend: 'webgl' }, { backend: 'webgpu', profile: 'mobile' },
        { backend: 'webgpu', adapter: { fallback: true } }, { backend: 'webgpu', adapter: { isFallbackAdapter: true } }]) {
        const capped = extractTelemetryBudgets({ ...meta, telemetry });
        assert.equal(capped.gpuOwnedCap, 160 * MiB);
        assert.equal(capped.cachedSourceCap, 160 * MiB);
        assert.equal(evaluateVerdict({ ...meta, telemetryBudgets: capped }).verdict, 'fail');
    }
    const constrained = { gpuDiag: { resources: { totalBytes: 180 * MiB }, cachedTextureBytes: 145 * MiB, gpuMemoryBudgetBytes: 160 * MiB } };
    const constrainedBudgets = extractTelemetryBudgets({ backend: 'webgpu', telemetry: constrained });
    assert.equal(constrainedBudgets.gpuOwnedCap, 160 * MiB);
    assert.equal(constrainedBudgets.cachedSourceCap, 160 * MiB);
    const tooLarge = evaluateVerdict({ backend: 'webgpu', telemetryBudgets: {
        ...budgets, gpuOwnedBytes: 256 * MiB + 1, cachedSourceBytes: desktopSourceCap + 1,
    } });
    assert.ok(tooLarge.failures.some(f => f.includes('cachedSourceBytes')));
    assert.ok(tooLarge.failures.some(f => f.includes('gpuOwnedBytes')));
});

test('compare.mjs computes OKLab ΔE, SSIM, regional verdicts, and telemetry/structural gates', () => {
    const base = makePng(32, 32, (x, y) => [60 + x * 2, 90 + y * 2, 70, 255]);
    const same = makePng(32, 32, (x, y) => [60 + x * 2, 90 + y * 2, 70, 255]);
    const shifted = makePng(32, 32, (x, y) => (
        x < 16
            ? [60 + x * 2, 90 + y * 2, 70, 255]
            : [220, 40, 180, 255]
    ));

    // Attribution: left half = landGround, right half = agentBody
    const attr = new Uint32Array(32 * 32);
    for (let y = 0; y < 32; y++) {
        for (let x = 0; x < 32; x++) {
            attr[y * 32 + x] = encodeAttributionWord({
                recordIndex: x < 16 ? 0 : 1,
                regionClass: x < 16 ? REGION_CLASS.landGround : REGION_CLASS.agentBody,
            });
        }
    }

    assert.equal(oklabDeltaEJnd(100, 120, 80, 100, 120, 80), 0);
    assert.ok(oklabDeltaEJnd(60, 90, 70, 220, 40, 180) > JND_DELTA_E * 10);

    const cmpPass = comparePngBuffers(base, same, { attribution: attr, attributionFormat: 'r32uint' });
    assert.equal(cmpPass.weightedSsim, 1);
    assert.equal(cmpPass.perceptualByRegion.landGround.p999DeltaE, 0);
    assert.equal(cmpPass.perceptualByRegion.agentBody.p999DeltaE, 0);
    const vPass = evaluateVerdict({
        caseId: 'synthetic-pass',
        perceptualByRegion: cmpPass.perceptualByRegion,
        parityAttribution: cmpPass.parityAttribution,
        structural: { labelCollisionPairs: 0, bodyOverlapPairs: 0 },
        telemetryBudgets: { derivedCpuBytes: 8_000_000, gpuOwnedBytes: 32_000_000 },
    });
    assert.equal(vPass.verdict, 'pass');

    const cmpFail = comparePngBuffers(base, shifted, { attribution: attr, attributionFormat: 'r32uint' });
    assert.equal(cmpFail.perceptualByRegion.landGround.p999DeltaE, 0);
    assert.ok(cmpFail.perceptualByRegion.agentBody.p999DeltaE > 3.0);
    assert.equal(cmpFail.perceptualByRegion.agentBody.shareOverJnd, 1);
    assert.equal(cmpFail.parityAttribution.unclassifiedNonRimOver1, 512);
    const vFail = evaluateVerdict({
        caseId: 'synthetic-fail',
        perceptualByRegion: cmpFail.perceptualByRegion,
        parityAttribution: cmpFail.parityAttribution,
        structural: { labelCollisionPairs: 1, bodyOverlapPairs: 0 },
        telemetryBudgets: { derivedCpuBytes: 250_000_000, gpuOwnedBytes: 250_000_000 },
    });
    assert.equal(vFail.verdict, 'fail');
    assert.ok(vFail.failures.length >= 4);

    // Real nested meta.json telemetry extraction & calibrated honest caps
    const extractedReal = extractTelemetryBudgets({
        telemetry: {
            canvasBudget: {
                resources: {
                    totalBytes: 710_000_000, // includes ~639 MB pre-existing cpuDecodedEstimateBytes
                    ownershipLeaves: {
                        cpuDecodedEstimateBytes: 639_000_000,
                        cpuDerivedEstimateBytes: 24_000_000,
                        gpuOwnedBytes: 42_000_000,
                    },
                },
                cacheStats: {
                    agentSprites: { gpuEquippedMaxComposeMs: 0 },
                },
            },
            pathDiag: { flow: { avgLookupMs: 0 } },
        },
    });
    assert.equal(extractedReal.derivedCpuBytes, 24_000_000);
    assert.equal(extractedReal.derivedCpuCap, DEFAULT_TELEMETRY_CAPS.derivedCpuCap);
    assert.equal(extractedReal.gpuOwnedBytes, 42_000_000);
    assert.equal(extractedReal.gpuOwnedCap, DEFAULT_TELEMETRY_CAPS.gpuOwnedCap);
    assert.equal(extractedReal.unifiedBytes, 710_000_000);
    assert.equal('gpuEquippedMaxComposeMs' in extractedReal, false);
    assert.equal('pathLookupAvgMs' in extractedReal, false);

    const vNestedPass = evaluateVerdict({
        caseId: 'nested-telemetry-pass',
        perceptualByRegion: cmpPass.perceptualByRegion,
        parityAttribution: cmpPass.parityAttribution,
        fence: { greenFillShare: 0.04 },
        requireFenceMetadata: true,
        telemetryBudgets: extractedReal,
    });
    assert.equal(vNestedPass.verdict, 'pass', `expected pass with realistic decoded bitmaps, got ${vNestedPass.failures.join('; ')}`);

    // Also verify direct ownershipLeaves + gpuDiag fallback + strict failures
    const extractedFallback = extractTelemetryBudgets({
        telemetry: {
            canvasBudget: { ownershipLeaves: { cpuDerivedEstimateBytes: 120_000_000 }, totalBytes: 700_000_000 },
            gpuDiag: { resources: { totalBytes: 180_000_000 } },
        },
    });
    const vNestedFail = evaluateVerdict({
        caseId: 'nested-telemetry-fail',
        perceptualByRegion: cmpPass.perceptualByRegion,
        parityAttribution: cmpPass.parityAttribution,
        fence: { greenFillShare: 0.60 },
        requireFenceMetadata: true,
        telemetryBudgets: extractedFallback,
    });
    assert.equal(vNestedFail.verdict, 'fail');
    assert.ok(vNestedFail.failures.some((f) => f.includes('derivedCpuBytes')));
    assert.ok(vNestedFail.failures.some((f) => f.includes('gpuOwnedBytes')));
    assert.ok(vNestedFail.failures.some((f) => f.includes('greenFillShare')));
});

const NOON_GOLDEN = 'readme-noon-1920x1080-webgpu';
const NIGHT_GOLDEN = 'readme-night-1920x1080-webgpu';

function schema2Metadata(structural) {
    return {
        schemaVersion: 2, structural, pageErrors: [], attributionFormat: 'r32uint',
        spriteIds: ['agent.claude.sonnet'],
        telemetry: { cacheStats: { agentSprites: { activeProfileKeys: ['agent.claude.sonnet|claude|0'] } } },
        telemetryBudgets: { derivedCpuBytes: 128, gpuOwnedBytes: 256 },
    };
}

function writeVisualCase(root, caseId, png, metadata = {}) {
    const dir = path.join(root, caseId);
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, 'composite.png'), PNG.sync.write(png));
    if (metadata.schemaVersion === 2 && metadata.attributionFormat) {
        writeCaseAttribution(dir, Buffer.alloc(png.data.length).toString('base64'));
    }
    writeFileSync(path.join(dir, 'meta.json'), JSON.stringify({
        schemaVersion: 1,
        caseId,
        backend: 'webgpu',
        backing: [png.width, png.height],
        adapter: { vendor: 'nvidia', architecture: 'blackwell', fallback: false },
        determinism: { selfStableBytes: true, ladderLevel: 0, nondeterministicMasks: [] },
        fence: { greenFillShare: 0.02, terrainKey: 'fixture:summer', presentGeneration: 3 },
        ...metadata,
    }));
    return dir;
}

function runGateCli(...args) {
    return spawnSync(process.execPath, [path.join(ROOT, 'scripts/visual/compare.mjs'), '--gate', ...args], {
        cwd: ROOT, encoding: 'utf8', timeout: 10_000,
    });
}

test('v2 integrity and candidate gates require observations and reject schema downgrade', t => {
    const root = makeTempDir('cv-structure-');
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const goldenDir = path.join(root, 'golden');
    const candidateDir = path.join(root, 'candidate');
    const png = makePng(16, 12, () => [80, 120, 90]);
    const structural = observeVisualStructure(visualRenderer(), isAttentionStatus);
    const metadata = schema2Metadata(structural);
    for (const id of REQUIRED_GOLDEN_CASES) {
        writeVisualCase(goldenDir, id, png);
        writeVisualCase(candidateDir, id, png);
    }
    writeVisualCase(goldenDir, NOON_GOLDEN, png, metadata);
    assert.equal(runVisualGate({ goldenDir }).pass, true);
    writeVisualCase(candidateDir, NIGHT_GOLDEN, png, metadata);
    writeVisualCase(candidateDir, NOON_GOLDEN, png);
    const compare = () => runVisualGate({ goldenDir, candidateDir });
    assert.equal(compare().pass, false);
    writeVisualCase(candidateDir, NOON_GOLDEN, png, metadata);
    assert.equal(compare().pass, true);
    for (const invalid of [undefined, null, -1, 0.5, '0']) {
        writeVisualCase(candidateDir, NOON_GOLDEN, png, {
            ...metadata, structural: { ...structural, hiddenHeads: invalid },
        });
        assert.match(compare().verdicts.flatMap(v => v.failures).join(), /structural.hiddenHeads/);
    }
    writeVisualCase(goldenDir, NOON_GOLDEN, png, { schemaVersion: 2 });
    const invalid = runVisualGate({ goldenDir });
    assert.equal(invalid.pass, false);
    assert.match(invalid.verdicts.flatMap(v => v.failures).join(), /structural.intentional.depthOverlapPairs/);
    const hidden = evaluateVerdict({ schemaVersion: 2, structural: { ...structural, bodies: 1, criticalBodies: 1, hiddenHeads: 1 } });
    assert.deepEqual(hidden.failures, ['structural.hiddenHeads 1 > 0']);
});

test('every default capture has a tracked WebGPU reference with the requested Frontier settings and no uncompared debug PNGs', () => {
    const options = captureArgs([]);
    for (const item of options.scenarios) {
        const id = captureCaseId(item, options.sizes[0], options);
        const dir = path.join(options.goldenDir, id);
        const meta = JSON.parse(readFileSync(path.join(dir, 'meta.json'), 'utf8'));
        assert.equal(meta.caseId, id);
        assert.equal(meta.backend, 'webgpu');
        assert.equal(meta.schemaVersion, 2);
        assert.equal(meta.frontier.featureMask, item.frontier ? 31 : 0, id);
        assert.equal(existsSync(path.join(dir, 'composite.png')), true, id);
        assert.equal(existsSync(path.join(dir, 'scene.png')), false, id);
        assert.equal(existsSync(path.join(dir, 'emission.png')), false, id);
    }
});

test('identical pixels cannot conceal a disabled Frontier pass or the wrong backend', (t) => {
    const root = makeTempDir('cv-frontier-mask-');
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const goldenDir = path.join(root, 'golden');
    const candidateDir = path.join(root, 'candidate');
    const id = NIGHT_GOLDEN + '-frontier';
    const base = makePng(16, 12, () => [80, 120, 90]);
    const frontier = { featureMask: 31 };
    writeVisualCase(goldenDir, id, base, { frontier });
    for (const metadata of [{}, { frontier: { featureMask: 30 } }, { frontier, backend: 'webgl' }]) {
        writeVisualCase(candidateDir, id, base, metadata);
        assert.equal(runVisualGate({ goldenDir, candidateDir }).pass, false);
    }
    writeVisualCase(candidateDir, id, base, { frontier });
    assert.equal(runVisualGate({ goldenDir, candidateDir }).pass, true);
});

test('golden-integrity fails on missing or empty golden directories and requires both controls', (t) => {
    const goldenDir = makeTempDir('cv-w0d-empty-golden-');
    t.after(() => rmSync(goldenDir, { recursive: true, force: true }));
    for (const dir of [goldenDir, path.join(goldenDir, 'absent')]) {
        const report = runVisualGate({ goldenDir: dir });
        assert.equal(report.mode, 'golden-integrity');
        assert.equal(report.pass, false);
        assert.equal(report.goldenCases, 0);
        assert.equal(report.failures.length, 6);
    }
    const cli = runGateCli(`--golden-dir=${goldenDir}`);
    assert.equal(cli.status, 1, cli.stdout);
    assert.match(cli.stdout, /mode: golden-integrity \(pass --candidate-dir <dir> for checkout pixel diff\)/);
    assert.match(cli.stderr, new RegExp(NOON_GOLDEN));

    writeVisualCase(goldenDir, NOON_GOLDEN, makePng(16, 12, () => [80, 120, 90]));
    const partial = runVisualGate({ goldenDir });
    assert.equal(partial.pass, false);
    assert.equal(partial.verdicts[0].verdict, 'pass');
    assert.match(partial.failures[0], new RegExp(NIGHT_GOLDEN));
});

test('golden-integrity checks composite.png, backing size, attribution, and rejects uncompared debug PNGs in tracked goldens', (t) => {
    const goldenDir = makeTempDir('cv-w0d-golden-');
    t.after(() => rmSync(goldenDir, { recursive: true, force: true }));
    const base = makePng(16, 12, () => [80, 120, 90]);
    for (const id of REQUIRED_GOLDEN_CASES.slice(2)) writeVisualCase(goldenDir, id, base);
    const noon = writeVisualCase(goldenDir, NOON_GOLDEN, base);
    const night = writeVisualCase(goldenDir, NIGHT_GOLDEN, base);
    const attribution = path.join(noon, 'attribution.bin.gz');
    const rawAttribution = path.join(night, 'attribution.bin');
    writeFileSync(attribution, gzipSync(Buffer.alloc(base.data.length)));
    writeFileSync(rawAttribution, Buffer.alloc(base.data.length));

    const valid = runVisualGate({ goldenDir });
    assert.equal(valid.pass, true, JSON.stringify(valid.verdicts));
    assert.equal(valid.goldenCases, 6);
    assert.ok(valid.verdicts.every((v) => !Object.hasOwn(v, 'perceptualByRegion')));

    // Uncompared scene.png / emission.png stay in candidate --out dirs only;
    // tracked goldens must reject them, and acceptVisualCase must not copy them.
    writeFileSync(path.join(noon, 'scene.png'), PNG.sync.write(base));
    writeFileSync(path.join(noon, 'emission.png'), PNG.sync.write(base));
    const withDebug = runVisualGate({ goldenDir });
    assert.equal(withDebug.pass, false);
    const debugFailures = withDebug.verdicts.flatMap((v) => v.failures).join('\n');
    assert.match(debugFailures, /scene\.png: uncompared debug PNG forbidden in tracked golden/);
    assert.match(debugFailures, /emission\.png: uncompared debug PNG forbidden in tracked golden/);
    rmSync(path.join(noon, 'scene.png'));
    rmSync(path.join(noon, 'emission.png'));

    // acceptVisualCase keeps scene.png/emission.png in candidate dir and omits them from golden.
    const candidateRoot = makeTempDir('cv-w0d-accept-debug-');
    t.after(() => rmSync(candidateRoot, { recursive: true, force: true }));
    const candNoon = writeVisualCase(candidateRoot, NOON_GOLDEN, base);
    writeFileSync(path.join(candNoon, 'scene.png'), PNG.sync.write(base));
    writeFileSync(path.join(candNoon, 'emission.png'), PNG.sync.write(base));
    const promotedNoon = path.join(candidateRoot, 'promoted', NOON_GOLDEN);
    mkdirSync(promotedNoon, { recursive: true });
    writeFileSync(path.join(promotedNoon, 'scene.png'), 'stale');
    writeFileSync(path.join(promotedNoon, 'emission.png'), 'stale');
    acceptVisualCase(candNoon, promotedNoon, NOON_GOLDEN);
    assert.equal(existsSync(path.join(candNoon, 'scene.png')), true);
    assert.equal(existsSync(path.join(candNoon, 'emission.png')), true);
    assert.equal(existsSync(path.join(promotedNoon, 'composite.png')), true);
    assert.equal(existsSync(path.join(promotedNoon, 'meta.json')), true);
    assert.equal(existsSync(path.join(promotedNoon, 'scene.png')), false);
    assert.equal(existsSync(path.join(promotedNoon, 'emission.png')), false);

    writeFileSync(path.join(noon, 'composite.png'), PNG.sync.write(makePng(8, 6, () => [0, 0, 0])));
    writeFileSync(attribution, gzipSync(Buffer.alloc(base.data.length - 4)));
    writeFileSync(rawAttribution, Buffer.alloc(base.data.length + 4));
    writeVisualCase(goldenDir, NIGHT_GOLDEN, base, { determinism: { selfStableBytes: false }, fence: null });
    const invalid = runVisualGate({ goldenDir });
    assert.equal(invalid.pass, false);
    const failures = invalid.verdicts.flatMap((v) => v.failures).join('\n');
    assert.match(failures, /composite\.png: 8x6 does not match meta\.backing 16x12/);
    assert.match(failures, /attribution\.bin\.gz: expected 768 bytes, got 764/);
    assert.match(failures, /attribution\.bin: expected 768 bytes, got 772/);
    assert.match(failures, /determinism\.selfStableBytes/);
    assert.match(failures, /fence\.greenFillShare/);
});

test('candidate comparison requires capture files and metadata and rejects one changed pixel at the 99.9th percentile on a 16×12 fixture', (t) => {
    const root = makeTempDir('cv-w0d-candidate-');
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const goldenDir = path.join(root, 'golden');
    const candidateDir = path.join(root, 'candidate');
    const options = { goldenDir, candidateDir };
    const baseColor = [80, 120, 90];
    const changedColor = [250, 250, 250];
    const base = makePng(16, 12, () => baseColor);
    writeVisualCase(goldenDir, NOON_GOLDEN, base);

    const missingDir = runVisualGate(options);
    assert.equal(missingDir.pass, false);
    assert.match(missingDir.failures[0], /candidate directory does not exist/);

    mkdirSync(path.join(candidateDir, NOON_GOLDEN), { recursive: true });
    const missingFiles = runVisualGate(options);
    assert.equal(missingFiles.pass, false);
    assert.match(missingFiles.verdicts[0].failures.join('\n'), /composite\.png/);
    assert.match(missingFiles.verdicts[0].failures.join('\n'), /meta\.json/);

    writeVisualCase(candidateDir, NOON_GOLDEN, base, { adapter: null, determinism: null, fence: null });
    const invalidMeta = runVisualGate(options);
    assert.equal(invalidMeta.pass, false);
    const failures = invalidMeta.verdicts[0].failures.join('\n');
    assert.match(failures, /selfStableBytes/);
    assert.match(failures, /adapter\.fallback/);
    assert.match(failures, /greenFillShare/);

    writeVisualCase(candidateDir, NOON_GOLDEN, base);
    assert.equal(runVisualGate(options).pass, true);

    assert.ok(oklabDeltaEJnd(...baseColor, ...changedColor) > 3);
    const head = makePng(base.width, base.height, (x, y) => x === 0 && y === 0 ? changedColor : baseColor);
    writeVisualCase(candidateDir, NOON_GOLDEN, head);
    const cli = runGateCli(`--golden-dir=${goldenDir}`, `--candidate-dir=${candidateDir}`, '--json');
    assert.equal(cli.status, 1, cli.stderr || cli.stdout);
    const report = JSON.parse(cli.stdout);
    assert.equal(report.mode, 'golden-diff');
    assert.equal(report.pass, false);
    assert.match(report.verdicts[0].failures.join('\n'), /p999DeltaE .* > 3/);
});

test('captures and accepted goldens discard stale attribution when the new frame has none', (t) => {
    const root = makeTempDir('cv-w0d-stale-attribution-');
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const caseDir = path.join(root, 'capture');
    const goldenDir = path.join(root, 'golden');
    const files = ['attribution.bin', 'attribution.bin.gz'];
    for (const dir of [caseDir, goldenDir]) {
        mkdirSync(dir);
        for (const file of files) writeFileSync(path.join(dir, file), 'stale');
    }
    writeVisualCase(root, 'capture', makePng(16, 12, () => [80, 120, 90]));
    writeCaseAttribution(caseDir, null);
    for (const file of files) assert.equal(existsSync(path.join(caseDir, file)), false, file);
    acceptVisualCase(caseDir, goldenDir);
    for (const file of files) assert.equal(existsSync(path.join(goldenDir, file)), false, file);
    assert.equal(readFileSync(path.join(goldenDir, 'meta.json'), 'utf8'), readFileSync(path.join(caseDir, 'meta.json'), 'utf8'));
});

test('candidate and explicit comparisons read gzip and raw attribution and reject corrupt gzip', (t) => {
    const root = makeTempDir('cv-w0d-attribution-');
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const goldenDir = path.join(root, 'golden');
    const candidateDir = path.join(root, 'candidate');
    const png = makePng(16, 12, () => [80, 120, 90]);
    const options = { goldenDir, candidateDir };
    const ref = writeVisualCase(goldenDir, NOON_GOLDEN, png);
    const candidate = writeVisualCase(candidateDir, NOON_GOLDEN, png, { attributionFormat: 'r32uint' });
    const raw = path.join(candidate, 'attribution.bin');
    const compressed = `${raw}.gz`;
    const word = encodeAttributionWord({ recordIndex: 0, regionClass: REGION_CLASS.landGround });
    const bytes = Buffer.alloc(png.data.length);
    for (let offset = 0; offset < bytes.length; offset += 4) bytes.writeUInt32LE(word, offset);
    const compareFile = (file) => spawnSync(process.execPath, [
        path.join(ROOT, 'scripts/visual/compare.mjs'),
        '--base', path.join(ref, 'composite.png'), '--head', path.join(candidate, 'composite.png'),
        '--meta', path.join(candidate, 'meta.json'), '--attribution', file,
    ], { cwd: ROOT, encoding: 'utf8', timeout: 10_000 });

    writeFileSync(raw, bytes);
    for (const file of [raw, compressed]) {
        if (file === compressed) {
            writeFileSync(raw, 'stale raw attribution');
            writeFileSync(compressed, gzipSync(bytes));
        }
        const gate = runVisualGate(options);
        assert.equal(gate.pass, true, JSON.stringify(gate.verdicts));
        assert.equal(gate.verdicts[0].perceptualByRegion.landGround.pixels, 192);
        const cli = compareFile(file);
        assert.equal(cli.status, 0, cli.stderr);
        assert.equal(JSON.parse(cli.stdout).perceptualByRegion.landGround.pixels, 192);
    }

    writeFileSync(raw, bytes);
    writeFileSync(compressed, 'corrupt gzip');
    const gate = runVisualGate(options);
    assert.equal(gate.pass, false);
    assert.match(gate.verdicts[0].failures.join('\n'), /attribution\.bin\.gz: incorrect header check/);
    const cli = compareFile(compressed);
    assert.equal(cli.status, 1, cli.stdout);
    assert.match(cli.stderr, /attribution\.bin\.gz: incorrect header check/);
});

// ---------------------------------------------------------------------------
// 6. board.mjs nearest-neighbor 1x/2x/3x PNG + HTML generation
// ---------------------------------------------------------------------------

test('board.mjs generates valid 1x/2x/3x nearest-neighbor PNGs, heatmap, and self-contained HTML', () => {
    const tmpDir = makeTempDir('cv-w0d-board-');
    try {
        const base = makePng(16, 12, (x, y) => [50 + x * 4, 80 + y * 5, 90, 255]);
        const head = makePng(16, 12, (x, y) => (
            x === 5 && y === 4 ? [240, 60, 200, 255] : [50 + x * 4, 80 + y * 5, 90, 255]
        ));

        // Verify nearest-neighbor upscale exact pixel preservation
        const scaled2 = scaleNearestPng(base, 2);
        assert.equal(scaled2.width, 32);
        assert.equal(scaled2.height, 24);
        assert.equal(scaled2.data[(0 * 32 + 0) * 4], base.data[0]);
        assert.equal(scaled2.data[(1 * 32 + 1) * 4], base.data[0]);

        const out = generateVisualBoard({
            name: 'unit-test-board',
            basePng: base,
            headPng: head,
            outDir: tmpDir,
            rois: [{ label: 'diff-spot', x: 4, y: 3, w: 4, h: 4 }],
            scales: [1, 2, 3],
        });

        assert.equal(out.heatmapStats.overJndPixels, 1);
        assert.equal(existsSync(out.files.html), true);
        assert.equal(existsSync(out.files.heatmap), true);
        assert.equal(existsSync(out.files.verdict), true);

        const html = readFileSync(out.files.html, 'utf8');
        assert.ok(html.includes('image-rendering: pixelated'));
        assert.ok(html.includes('diff-spot'));
        assert.ok(html.includes('board-1x.png'));

        for (const scale of [1, 2, 3]) {
            const boardFile = out.files.boards[`${scale}x`];
            assert.equal(existsSync(boardFile), true);
            const parsed = PNG.sync.read(readFileSync(boardFile));
            assert.equal(parsed.width, 16 * scale * 3 + 4);
            assert.equal(parsed.height, 12 * scale);
        }
    } finally {
        rmSync(tmpDir, { recursive: true, force: true });
    }
});

test('missing Frontier references, page exceptions and deleted sprites fail visual gates', t => {
    const root = makeTempDir('cv-metadata-');
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const goldenDir = path.join(root, 'golden');
    const candidateDir = path.join(root, 'candidate');
    const png = makePng(16, 12, () => [80, 120, 90]);
    for (const id of REQUIRED_GOLDEN_CASES.slice(0, 2)) writeVisualCase(goldenDir, id, png);
    const missing = runVisualGate({ goldenDir });
    assert.equal(missing.failures.length, 4);
    assert.ok(missing.failures.every(message => message.endsWith('-frontier')));
    for (const id of REQUIRED_GOLDEN_CASES) {
        for (const dir of [goldenDir, candidateDir]) writeVisualCase(dir, id, png, { records: [{ id: 'building.command:column:1' }] });
    }
    assert.equal(runVisualGate({ goldenDir }).pass, true);
    for (const [meta, expected] of [
        [{ pageErrors: ['render threw'] }, /pageErrors/],
        [{ telemetry: { caches: ['agent.missing.example|test|raw'] } }, /agent.missing.example/],
        [{ records: [{ id: 'prop:prop.gone:whole' }] }, /prop.gone/],
    ]) {
        const dir = writeVisualCase(candidateDir, NOON_GOLDEN, png, meta);
        assert.throws(() => acceptVisualCase(dir, path.join(goldenDir, NOON_GOLDEN)), expected);
        assert.match(runVisualGate({ goldenDir, candidateDir }).verdicts.flatMap(v => v.failures).join(), expected);
        writeVisualCase(goldenDir, NOON_GOLDEN, png, meta);
        const report = runVisualGate({ goldenDir });
        assert.equal(report.pass, false);
        assert.match(report.verdicts.flatMap(v => v.failures).join(), expected);
        writeVisualCase(goldenDir, NOON_GOLDEN, png);
    }
    assert.equal(caseVerdict({ targets: { composite: { status: 'pass' } }, pageErrors: ['render threw'] }), 'fail');
});

test('feet audit skips declared unauthored cells but fails an empty candidate facing', t => {
    const root = makeTempDir('cv-feet-');
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const audit = (...args) => spawnSync(process.execPath, [
        path.join(ROOT, 'scripts/sprites/feet-audit.mjs'), '--id=agent.claude.fable', '--json', ...args,
    ], { cwd: ROOT, encoding: 'utf8' });
    const shipped = audit();
    assert.equal(shipped.status, 0, shipped.stderr);
    const report = JSON.parse(shipped.stdout);
    const wait = report.characters[0].strips[0].groups.find(g => g.name === 'wait');
    assert.equal(wait.directions.n.frames[0].skipped, 'unauthored');
    assert.equal(wait.directions.e.frames[0].pass, true);
    assert.ok(report.coverage.authored > 0 && report.coverage.unauthored > 0);
    const blank = path.join(root, 'blank.png');
    writeFileSync(blank, PNG.sync.write(new PNG({ width: 8 * 92, height: 92, fill: true })));
    const missing = audit('--directions=n', `--strip=${blank}`, '--groups=strike:0-0');
    assert.equal(missing.status, 1, missing.stderr);
    assert.match(JSON.parse(missing.stdout).failures[0], /n#0.*missing authored frame/);
});

test('baked terrain rejects blank paving, missing land and out-of-band seasonal turf', () => {
    const metrics = { season: 'winter', turfSaturation: 0.55, holes: 1, paving: { road: { pairs: 2000, split: 0 } } };
    const result = evaluateGate([], { bakedGround: [metrics] }, loadArtBudget());
    assert.equal(result.violations.filter(v => v.rule === 'bakedGround').length, 3);
});

test('art analysis rejects invalid flags and any unmatched sprite filter even in advisory mode', () => {
    const analyze = (...args) => spawnSync(process.execPath, [
        path.join(ROOT, 'scripts/sprites/art-analyze.mjs'), ...args, '--no-feet-audit',
    ], { cwd: ROOT, encoding: 'utf8' });
    for (const [args, expected] of [
        [['--season=summer'], /unknown argument/],
        [['--ids='], /--ids requires/],
        [['--ids=does.not.exist'], /no manifest ids match: does\.not\.exist/],
        [['--ids=agent.claude.fable,does.not.exist'], /no manifest ids match: does\.not\.exist/],
        [['--gate', '--ids=agent.claude.fable', '--ids=missing.*'], /no manifest ids match: missing\.\*/],
    ]) {
        const result = analyze(...args);
        assert.equal(result.status, 1, args.join(' '));
        assert.match(result.stderr, expected);
    }
    const overlap = analyze('--ids=agent.claude.fable,agent.claude.fable.portrait*,agent.claude.fable.portraitAlert');
    assert.equal(overlap.status, 0, overlap.stderr);
});

test('a legacy portrait cannot borrow Tier A headroom from another expression or its body sheet', () => {
    const id = 'agent.gemini.helium.portraitAlert';
    const { results, summary } = runArtAnalysis({ ids: [id] });
    const budget = loadArtBudget();
    assert.equal(results.length, 1);
    assert.equal(results[0].id, id);
    assert.equal(evaluateGate(results, summary, budget).pass, true);
    // Keep the fixture valid when this expression improves and loses its exception.
    budget.legacyAllowlist[id] = { maxTierA: 0.11 };
    results[0].tierA = 0.11;
    assert.equal(evaluateGate(results, summary, budget).pass, true);
    results[0].tierA = 0.1101;
    assert.equal(evaluateGate(results, summary, budget).pass, false);
});

test('schema 2 scenes with bodies require telemetry and page error evidence at every gate', t => {
    const root = makeTempDir('cv-profile-keys-');
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const goldenDir = path.join(root, 'golden');
    const candidateDir = path.join(root, 'candidate');
    const png = makePng(16, 12, () => [80, 120, 90]);
    const telemetry = activeProfileKeys => ({ cacheStats: { agentSprites: { activeProfileKeys } } });
    const metadata = schema2Metadata({ ...observeVisualStructure(visualRenderer(), isAttentionStatus), bodies: 1 });
    const failures = options => runVisualGate(options).verdicts.flatMap(v => v.failures).join();
    for (const id of REQUIRED_GOLDEN_CASES) {
        for (const dir of [goldenDir, candidateDir]) writeVisualCase(dir, id, png, metadata);
    }
    assert.equal(runVisualGate({ goldenDir, candidateDir }).pass, true);
    assert.equal(runVisualGate({ goldenDir }).pass, true);
    for (const dir of [candidateDir, goldenDir]) {
        const broken = writeVisualCase(dir, NOON_GOLDEN, png, { ...metadata, attributionFormat: undefined });
        writeCaseAttribution(broken, null);
        assert.throws(() => acceptVisualCase(broken, path.join(root, 'accepted')), /attribution\.bin/);
        if (dir === goldenDir) assert.match(failures({ goldenDir }), /attribution\.bin/);
        assert.match(failures({ goldenDir, candidateDir }), /attribution\.bin/);
        writeVisualCase(dir, NOON_GOLDEN, png, metadata);
    }
    for (const [change, expected] of [
        [{ telemetryBudgets: undefined }, /telemetryBudgets/],
        [{ spriteIds: undefined }, /spriteIds/],
        [{ telemetryBudgets: { ...metadata.telemetryBudgets, derivedCpuBytes: 999_999_999 } }, /derivedCpuBytes 999999999 >/],
        [{ pageErrors: undefined }, /pageErrors/],
        [{ pageErrors: {} }, /pageErrors/],
        [{ telemetry: undefined }, /telemetry/],
        [{ telemetry: {} }, /activeProfileKeys/],
        [{ telemetry: telemetry([]) }, /activeProfileKeys/],
        [{ telemetry: telemetry([' ']) }, /activeProfileKeys/],
    ]) {
        const broken = { ...metadata, ...change };
        const dir = writeVisualCase(candidateDir, NOON_GOLDEN, png, broken);
        assert.throws(() => acceptVisualCase(dir, path.join(root, 'accepted')), expected);
        assert.match(failures({ goldenDir, candidateDir }), expected);
        writeVisualCase(candidateDir, NOON_GOLDEN, png, metadata);
        writeVisualCase(goldenDir, NOON_GOLDEN, png, broken);
        assert.match(failures({ goldenDir }), expected);
        assert.match(failures({ goldenDir, candidateDir }), expected);
        writeVisualCase(goldenDir, NOON_GOLDEN, png, metadata);
    }
});

test('parity propagates emission failures even with a passing composite', () => {
    const verdict = (emission, composite = 'pass') => caseVerdict({
        targets: { composite: { status: composite }, emission: { status: emission } },
    });
    assert.equal(verdict('pass'), 'pass');
    assert.equal(verdict('P1-limited'), 'P1-limited');
    assert.equal(verdict('fail'), 'fail');
    assert.equal(verdict('P1-limited', 'fail'), 'fail');
});

test('a 32 px shift of the northwest idle sprite cannot win a zero-overlap tie', t => {
    const root = makeTempDir('cv-feet-shift-');
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const id = 'agent.claude.opus';
    const sheet = PNG.sync.read(readFileSync(path.join(ROOT, 'claudeville/assets/sprites/characters', id, 'sheet.png')));
    const cell = 92, nw = 5 * cell, shift = 32;
    const shifted = new PNG({ width: 8 * cell, height: cell, fill: true });
    PNG.bitblt(sheet, shifted, nw, 6 * cell, cell - shift, cell, nw + shift, 0);
    const strip = path.join(root, 'shifted.png');
    writeFileSync(strip, PNG.sync.write(shifted));
    const result = spawnSync(process.execPath, [
        path.join(ROOT, 'scripts/sprites/feet-audit.mjs'), `--id=${id}`, '--json',
        '--directions=nw', `--strip=${strip}`, '--groups=strike:0-0',
    ], { cwd: ROOT, encoding: 'utf8' });
    assert.equal(result.status, 1, result.stderr);
    const frame = JSON.parse(result.stdout).characters[0].strips[0].groups[0].directions.nw.frames[0];
    assert.deepEqual([frame.dx, frame.dy, frame.iou], [0, 0, 0]);
    assert.deepEqual(frame.why, ['no overlap with reference feet']);
});

test('terrain analysis measures all four seasons and gates spring and autumn turf', () => {
    const { summary } = runArtAnalysis({ ids: ['terrain.grass-dirt'] });
    assert.deepEqual(summary.bakedGround.map(row => row.season).sort(), ['autumn', 'spring', 'summer', 'winter']);
    const budget = loadArtBudget();
    for (const season of ['spring', 'autumn']) budget.bakedTurfSaturationBySeason[season] = [0, 0];
    const { violations } = evaluateGate([], summary, budget);
    assert.deepEqual(violations.filter(v => v.rule === 'bakedGround').map(v => v.id).sort(), ['ground.autumn', 'ground.spring']);
});
