import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { gzipSync } from 'node:zlib';
import { PNG } from 'pngjs';
import { makeTempDir } from './support/tmp.mjs';
import { REGION_CLASS, classifyRecordRegion } from '../visual/attribution.mjs';
import {
    acceptStagedCasesAtomically,
    acceptVisualCase,
    captureVisualRun,
    captureCaseId,
    formatCaptureMetaJson,
    parseArgs as captureArgs,
    stripDuplicateCanvasBudget,
} from '../visual/capture.mjs';
import {
    DEFAULT_TELEMETRY_CAPS,
    REQUIRED_GOLDEN_CASES,
    extractTelemetryBudgets,
    projectGoldenMeta,
    runVisualGate,
    validateVisualCase,
} from '../visual/compare.mjs';
import { caseVerdict, parseArgs as parityArgs } from '../smoke/webgpu-parity.mjs';
import { isFiniteNumber } from '../world/validation-utils.mjs';

function makePng(width, height, fill = [80, 120, 90, 255]) {
    const png = new PNG({ width, height });
    for (let i = 0; i < png.data.length; i += 4) {
        png.data[i] = fill[0];
        png.data[i + 1] = fill[1];
        png.data[i + 2] = fill[2];
        png.data[i + 3] = fill[3];
    }
    return png;
}

function makeSchema2Structural() {
    return {
        labels: 2,
        bodies: 1,
        criticalBodies: 0,
        labelCollisionPairs: 0,
        bodyOverlapPairs: 0,
        hiddenHeads: 0,
        intentional: { depthOverlapPairs: 0, xrayHeads: 0 },
    };
}

function makeFullCaptureMeta(caseId, png, overrides = {}) {
    return {
        schemaVersion: 2,
        caseId,
        scenario: 'readme-showcase',
        hour: 12,
        weather: 'clear',
        zoom: 2,
        date: '2026-07-15',
        season: 'summer',
        backend: 'webgpu',
        backing: [png.width, png.height],
        dpr: 1,
        adapter: { vendor: 'nvidia', architecture: 'blackwell', fallback: false },
        frontier: { featureMask: caseId.endsWith('-frontier') ? 31 : 0 },
        determinism: { selfStableBytes: true, ladderLevel: 0, nondeterministicMasks: [] },
        fence: {
            elapsedMs: 120,
            terrainKey: 'fixture:summer',
            presentGeneration: 4,
            centerRgb: [80, 120, 90],
            greenFillShare: 0.02,
            distinctInteriorColors: 16,
        },
        attributionFormat: 'r32uint',
        structural: makeSchema2Structural(),
        recordsCount: 2,
        marksCount: 1,
        records: [
            { index: 0, id: 'building.forge:wall:0', layer: 1, flags: 0 },
            { index: 1, id: 'agent:worker-1-head', layer: 3, flags: 0 },
            { index: 2, id: 'mark:0', layer: 8, flags: 8, mark: true },
        ],
        telemetry: {
            canvasBudget: {
                resources: {
                    totalBytes: 420_000_000,
                    ownershipLeaves: {
                        cpuDecodedEstimateBytes: 220_000_000,
                        cpuDerivedEstimateBytes: 18_000_000,
                        gpuOwnedBytes: 90_000_000,
                    },
                },
                cacheStats: {
                    agentSprites: {
                        cpuDerivedEstimateBytes: 12_000_000,
                        gpuEquippedMaxComposeMs: 2.5,
                        activeProfileKeys: ['agent.claude.sonnet|claude|0'],
                    },
                },
                gpu: { backend: 'webgpu', resources: { totalBytes: 90_000_000 } },
                runtime: {
                    gpuWorld: { duplicated: true },
                    pathfinder: { duplicated: true },
                    harbor: { ships: 1 },
                },
            },
            cacheStats: {
                agentSprites: {
                    cpuDerivedEstimateBytes: 12_000_000,
                    gpuEquippedMaxComposeMs: 2.5,
                    activeProfileKeys: ['agent.claude.sonnet|claude|0'],
                },
            },
            gpuDiag: {
                backend: 'webgpu',
                resources: { totalBytes: 90_000_000 },
                cachedTextureBytes: 48_000_000,
                maxCachedTextureBytes: 256 * 1024 * 1024,
            },
            pathDiag: { flow: { avgLookupMs: 0.03 } },
            gpuTimerSupported: false,
            gpuPassTimestampsMs: null,
        },
        pageErrors: [],
        ...overrides,
    };
}

function writeCase(root, caseId, png, meta, { withAttribution = true } = {}) {
    const dir = path.join(root, caseId);
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, 'composite.png'), PNG.sync.write(png));
    writeFileSync(path.join(dir, 'meta.json'), `${JSON.stringify(meta, null, 2)}\n`);
    if (withAttribution) {
        writeFileSync(path.join(dir, 'attribution.bin.gz'), gzipSync(Buffer.alloc(png.data.length)));
    }
    return dir;
}

test('capture.mjs parseArgs treats space-separated and inline --out/--backend/--settle identically for reference matrix', () => {
    const bare = captureArgs([]);
    const inlineOut = captureArgs(['--out=/tmp/cv-out']);
    const spacedOut = captureArgs(['--out', '/tmp/cv-out']);
    const explicitDefaults = captureArgs(['--out', '/tmp/cv-out', '--backend=webgpu', '--settle', '3', '--accept']);

    const idsOf = (opts) => opts.scenarios.map((item) => captureCaseId(item, opts.sizes[0], opts));
    assert.equal(bare.scenarios.length, 6);
    assert.deepEqual(idsOf(inlineOut), idsOf(bare));
    assert.deepEqual(idsOf(spacedOut), idsOf(bare));
    assert.deepEqual(idsOf(explicitDefaults), idsOf(bare));
    assert.equal(spacedOut.out, '/tmp/cv-out');
    assert.equal(explicitDefaults.settleFrames, 3);
    assert.equal(explicitDefaults.accept, true);
});

test('capture.mjs parseArgs rejects empty --scenarios/--case, duplicate output IDs, and implicit partial --accept', () => {
    assert.throws(() => captureArgs(['--scenarios=,']), /Empty --scenarios/);
    assert.throws(() => captureArgs(['--scenarios= , ']), /Empty --scenarios/);
    assert.throws(() => captureArgs(['--case=,']), /Empty --case/);

    assert.throws(() => captureArgs(['--scenarios=readme-noon,readme-noon']), /Duplicate output caseId/);
    assert.throws(
        () => captureArgs(['--case=readme-showcase:12:clear:2,readme-showcase:12:clear:2']),
        /Duplicate output caseId/,
    );

    // Date tag disambiguates otherwise identical --case specs.
    const dated = captureArgs([
        '--case=readme-showcase:12:clear:2:2026-01-15,readme-showcase:12:clear:2:2026-07-15',
    ]);
    assert.equal(dated.scenarios.length, 2);
    assert.notEqual(
        captureCaseId(dated.scenarios[0], dated.sizes[0], dated),
        captureCaseId(dated.scenarios[1], dated.sizes[0], dated),
    );
    assert.match(dated.scenarios[0].id, /2026-01-15$/);

    // Partial --accept requires explicit --scenarios or --case.
    assert.throws(() => captureArgs(['--accept', '--date=2026-01-15']), /Partial --accept/);
    assert.throws(() => captureArgs(['--accept', '--backend=webgl']), /Partial --accept/);
    assert.doesNotThrow(() => captureArgs(['--accept', '--scenarios=readme-noon']));
    assert.doesNotThrow(() => captureArgs(['--accept', '--case=readme-showcase:12:clear:2']));
});

test('capture.mjs strips duplicate canvasBudget subtrees and formats records 1-line/entry', () => {
    const png = makePng(8, 8);
    const full = makeFullCaptureMeta('readme-noon-1920x1080-webgpu', png);
    const stripped = stripDuplicateCanvasBudget(full.telemetry);
    assert.equal('gpu' in stripped.canvasBudget, false);
    assert.equal('cacheStats' in stripped.canvasBudget, false);
    assert.equal('gpuWorld' in stripped.canvasBudget.runtime, false);
    assert.equal('pathfinder' in stripped.canvasBudget.runtime, false);
    assert.deepEqual(stripped.canvasBudget.runtime.harbor, { ships: 1 });
    assert.equal(stripped.canvasBudget.resources.ownershipLeaves.gpuOwnedBytes, 90_000_000);

    full.records[0].id = "literal $& $' $` $$";
    const formatted = formatCaptureMetaJson({ ...full, telemetry: stripped });
    assert.deepEqual(JSON.parse(formatted), { ...full, telemetry: stripped });
    const recordLines = formatted.split('\n').filter((line) => line.includes('"index":'));
    assert.equal(recordLines.length, full.records.length);
});

test('attribution.mjs classifies hyphenated -head agent records as agentAttachment', () => {
    assert.equal(classifyRecordRegion({ id: 'agent:1-head', layer: 2 }).regionClass, REGION_CLASS.agentAttachment);
    assert.equal(classifyRecordRegion({ id: 'agent:worker-42-head:0', layer: 2 }).regionClass, REGION_CLASS.agentAttachment);
    assert.equal(classifyRecordRegion({ id: 'agent:1:body', layer: 2 }).regionClass, REGION_CLASS.agentBody);
    assert.equal(classifyRecordRegion({ id: 'agent:headmaster:body', layer: 2 }).regionClass, REGION_CLASS.agentBody);
});

test('projectGoldenMeta and acceptVisualCase preserve telemetryBudgets, activeProfileKeys, and spriteIds and reject empty metadata', (t) => {
    const root = makeTempDir('cv-compact-proj-');
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const png = makePng(16, 12);
    const caseId = REQUIRED_GOLDEN_CASES[0];
    const fullMeta = makeFullCaptureMeta(caseId, png);

    const projected = projectGoldenMeta(fullMeta);
    assert.equal('records' in projected, false);
    assert.equal('canvasBudget' in projected.telemetry, false);
    assert.equal(projected.recordsCount, 2);
    assert.equal(projected.marksCount, 1);
    assert.deepEqual(projected.telemetry.cacheStats.agentSprites.activeProfileKeys, ['agent.claude.sonnet|claude|0']);
    assert.ok(projected.spriteIds.includes('building.forge'));
    assert.ok(projected.spriteIds.includes('agent.claude.sonnet'));
    assert.equal(projected.telemetryBudgets.derivedCpuBytes, 12_000_000);
    assert.equal(projected.telemetryBudgets.gpuOwnedBytes, 90_000_000);
    assert.equal(projected.telemetryBudgets.cachedSourceBytes, 48_000_000);
    assert.equal(projected.telemetryBudgets.gpuEquippedMaxComposeMs, undefined);
    assert.equal(projected.telemetryBudgets.pathLookupAvgMs, undefined);
    assert.deepEqual(extractTelemetryBudgets(projected), projected.telemetryBudgets);

    const stageDir = writeCase(root, caseId, png, fullMeta);
    const goldenCaseDir = path.join(root, 'golden', caseId);
    acceptVisualCase(stageDir, goldenCaseDir);
    const written = JSON.parse(readFileSync(path.join(goldenCaseDir, 'meta.json'), 'utf8'));
    assert.equal('records' in written, false);
    assert.deepEqual(written.telemetryBudgets, projected.telemetryBudgets);
    assert.deepEqual(written.spriteIds, projected.spriteIds);
    const validated = validateVisualCase(goldenCaseDir, {
        caseId,
        requireGoldenBackend: true,
        requireAttribution: true,
    });
    assert.deepEqual(validated.failures, []);

    const emptyStage = path.join(root, 'empty-stage');
    const emptyGolden = path.join(root, 'empty-golden');
    mkdirSync(emptyStage, { recursive: true });
    writeFileSync(path.join(emptyStage, 'meta.json'), '{}');
    assert.throws(() => acceptVisualCase(emptyStage, emptyGolden), /Refusing --accept.*composite.png missing/);
    assert.equal(existsSync(emptyGolden), false);
});

test('capture rejects identical, nested and symlinked output and golden roots before creating them', async t => {
    const root = makeTempDir('cv-out-overlap-');
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const alias = path.join(root, 'alias');
    const real = path.join(root, 'real');
    mkdirSync(real);
    symlinkSync(real, alias, 'junction');
    const goldenDir = path.join(real, 'new', 'golden');
    for (const out of [goldenDir, path.dirname(goldenDir), path.join(goldenDir, 'child'),
        path.join(alias, 'new', 'golden', 'child')]) {
        await assert.rejects(captureVisualRun({ out, goldenDir }), /--out and --golden-dir must not overlap/);
        assert.equal(existsSync(out), false);
    }
});

function stagePair(t) {
    const root = makeTempDir('cv-atomic-accept-');
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const goldenDir = path.join(root, 'golden');
    const png = makePng(8, 8);
    const staged = ['first', 'second'].map(caseId => {
        const meta = makeFullCaptureMeta(caseId, png);
        const caseDir = writeCase(root, caseId, png, meta);
        const target = path.join(goldenDir, caseId);
        mkdirSync(target, { recursive: true });
        writeFileSync(path.join(target, 'original'), caseId);
        return { caseId, caseDir, meta };
    });
    return { goldenDir, staged };
}

test('accept restores both originals after the second staged directory fails to install', t => {
    const { goldenDir, staged } = stagePair(t);
    const restored = [];
    const rename = (from, to) => {
        if (path.basename(from).startsWith('.staging-') && path.basename(to) === 'second') {
            throw new Error('second install failed');
        }
        if (path.basename(from).startsWith('.backup-')) restored.push(path.basename(to));
        renameSync(from, to);
    };
    assert.throws(() => acceptStagedCasesAtomically(staged, goldenDir, rename), /second install failed/);
    assert.deepEqual(restored, ['second', 'first']);
    assert.deepEqual(readdirSync(goldenDir).sort(), ['first', 'second']);
    for (const { caseId } of staged) {
        assert.equal(readFileSync(path.join(goldenDir, caseId, 'original'), 'utf8'), caseId);
    }
});

test('second rename failure removes a newly installed case without a previous golden', t => {
    const { goldenDir, staged } = stagePair(t);
    const fresh = path.join(goldenDir, 'new');
    let calls = 0;
    const rename = (from, to) => {
        if (++calls === 2) throw new Error('second rename failed');
        renameSync(from, to);
    };
    assert.throws(() => acceptStagedCasesAtomically(staged, fresh, rename), /second rename failed/);
    assert.deepEqual(readdirSync(fresh), []);
});

test('failed restore preserves the backup, reports its path and continues rollback', t => {
    const { goldenDir, staged } = stagePair(t);
    const log = t.mock.method(console, 'error', () => {});
    let backup;
    const rename = (from, to) => {
        if (path.basename(to) === 'second') {
            if (path.basename(from).startsWith('.staging-')) throw new Error('second install failed');
            backup = from;
            throw new Error('restore failed');
        }
        renameSync(from, to);
    };
    assert.throws(() => acceptStagedCasesAtomically(staged, goldenDir, rename), /second install failed/);
    assert.equal(readFileSync(path.join(backup, 'original'), 'utf8'), 'second');
    assert.equal(readFileSync(path.join(goldenDir, 'first', 'original'), 'utf8'), 'first');
    assert.ok(log.mock.calls.some(call => call.arguments.join(' ').includes(backup)));
    assert.deepEqual(readdirSync(goldenDir).sort(), [path.basename(backup), 'first']);
});

test('compare.mjs candidate mode fails closed on backing mismatch, missing attribution, ladderLevel, incomplete fence, adapter.fallback, and missing schema-2 budgets', (t) => {
    const root = makeTempDir('cv-failclosed-');
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const goldenDir = path.join(root, 'golden');
    const candidateDir = path.join(root, 'candidate');
    const png = makePng(16, 12);
    const caseId = REQUIRED_GOLDEN_CASES[0];

    const goldenMeta = projectGoldenMeta(makeFullCaptureMeta(caseId, png));
    writeCase(goldenDir, caseId, png, goldenMeta, { withAttribution: true });

    const validCandMeta = makeFullCaptureMeta(caseId, png);
    writeCase(candidateDir, caseId, png, validCandMeta, { withAttribution: true });
    assert.equal(runVisualGate({ goldenDir, candidateDir }).pass, true);

    const mutateAndAssertFail = (label, mutate, expectedPattern, opts = {}) => {
        const candMeta = structuredClone(validCandMeta);
        mutate(candMeta);
        const dir = writeCase(candidateDir, caseId, png, candMeta, opts);
        if (opts.withAttribution === false) {
            rmSync(path.join(dir, 'attribution.bin.gz'), { force: true });
            rmSync(path.join(dir, 'attribution.bin'), { force: true });
        }
        const report = runVisualGate({ goldenDir, candidateDir });
        assert.equal(report.pass, false, `${label} should fail`);
        const combined = report.verdicts.flatMap((v) => v.failures).join('\n');
        assert.match(combined, expectedPattern, `${label}: got ${combined}`);
    };

    mutateAndAssertFail('backing mismatch', (m) => { m.backing = [32, 24]; }, /does not match meta\.backing/);
    mutateAndAssertFail('null ladderLevel', (m) => { m.determinism.ladderLevel = null; }, /ladder level 0|ladderLevel/);
    mutateAndAssertFail('missing nondeterministicMasks', (m) => { delete m.determinism.nondeterministicMasks; }, /nondeterministicMasks/);
    mutateAndAssertFail('incomplete fence terrainKey', (m) => { m.fence.terrainKey = ''; }, /terrain key/);
    mutateAndAssertFail('incomplete fence presentGeneration', (m) => { m.fence.presentGeneration = 0; }, /present generation/);
    mutateAndAssertFail('null adapter.fallback', (m) => { m.adapter.fallback = null; }, /adapter\.fallback/);
    mutateAndAssertFail('missing attribution.bin.gz', (m) => { m.attributionFormat = null; }, /attribution\.bin/, { withAttribution: false });
    mutateAndAssertFail('missing schema-2 telemetryBudgets', (m) => {
        m.telemetry = { cacheStats: { agentSprites: { activeProfileKeys: ['agent.claude.sonnet|claude|0'] } } };
    }, /telemetryBudgets\./);

    // A schema 1 reference cannot relax a schema 2 candidate's own requirements.
    const legacy = { ...goldenMeta, schemaVersion: 1, attributionFormat: null, telemetryBudgets: undefined };
    const legacyDir = writeCase(goldenDir, caseId, png, legacy, { withAttribution: false });
    rmSync(path.join(legacyDir, 'attribution.bin.gz'));
    mutateAndAssertFail('unreferenced attribution', m => { delete m.attributionFormat; }, /attribution\.bin/, { withAttribution: false });
    mutateAndAssertFail('unreferenced budgets', m => {
        delete m.telemetry.gpuDiag;
        delete m.telemetry.canvasBudget.gpu;
        delete m.telemetry.canvasBudget.resources.ownershipLeaves.gpuOwnedBytes;
    }, /telemetryBudgets\.gpuOwnedBytes/);

    // Restoring valid candidate passes again.
    writeCase(candidateDir, caseId, png, validCandMeta, { withAttribution: true });
    assert.equal(runVisualGate({ goldenDir, candidateDir }).pass, true);
    assert.ok(DEFAULT_TELEMETRY_CAPS.derivedCpuCap > 0);
});

test('scaled parity keeps DPR 2 settled and gates both native replays', () => {
    const sizes = '--sizes=1921x1081,1512x982@2,1366x768@1.5';
    assert.ok(parityArgs([sizes]).sizes[1].flight);
    assert.deepEqual(parityArgs(['--scaled', sizes]).sizes.map(s => [s.dpr, s.flight]), [[1, null], [2, null]]);
    const row = { fxView: { divisor: 2 }, targets: { composite: { status: 'pass' } } };
    assert.equal(caseVerdict(row), 'fail');
    const passing = { shareLe1: 0.95, staticUnlit: { shareEq0: 1 } };
    for (const backend of ['webgl', 'webgpu']) {
        row.nativeReplay = { webgl: passing, webgpu: passing };
        assert.equal(caseVerdict(row), 'pass');
        row.nativeReplay[backend] = { ...passing, shareLe1: 0.94999 };
        assert.equal(caseVerdict(row), 'fail');
        row.nativeReplay[backend] = { ...passing, staticUnlit: { shareEq0: 0.99999 } };
        assert.equal(caseVerdict(row), 'fail');
        delete row.nativeReplay[backend];
        assert.equal(caseVerdict(row), 'fail');
    }
});

test('webgpu-parity caseVerdict fails on webglSelfStable null/false and isFiniteNumber rejects non-number coercion', () => {
    assert.equal(caseVerdict({ webglSelfStable: null, targets: { composite: { status: 'pass' } } }), 'fail');
    assert.equal(caseVerdict({ webglSelfStable: false, targets: { composite: { status: 'pass' } } }), 'fail');
    assert.equal(caseVerdict({ webglSelfStable: true, targets: { composite: { status: 'pass' } } }), 'pass');

    for (const bad of [null, undefined, '', '42', false, true, [], {}, NaN, Infinity, -Infinity]) {
        assert.equal(isFiniteNumber(bad), false, `expected isFiniteNumber(${JSON.stringify(bad)}) === false`);
    }
    for (const good of [0, -0, 1, -42.5]) {
        assert.equal(isFiniteNumber(good), true, `expected isFiniteNumber(${good}) === true`);
    }
    assert.equal(existsSync(path.join(process.cwd(), 'claudeville/visual/golden')), true);
});
