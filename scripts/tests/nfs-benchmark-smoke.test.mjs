import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { runBenchmarks } from '../smoke/nfs-benchmark.mjs';

const script = fileURLToPath(new URL('../smoke/nfs-benchmark.mjs', import.meta.url));

test('NFS count probes are repeatable without pinning pre-fix losses', async () => {
    const before = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
    const only = [
        'ws_backpressure_1mb', 'hooks_approval_retention', 'outcome_signals_300',
        'verified_outcomes_600', 'postfx_ladder_overload', 'palette_lut_500',
    ];
    const results = await runBenchmarks({ only, quiet: true });
    assert.deepEqual(Object.keys(results), only);
    assert.deepEqual(await runBenchmarks({ only: only.join(','), quiet: true }), results);
    assert.deepEqual(Object.getOwnPropertyDescriptor(globalThis, 'localStorage'), before);

    const { closed, closedAt } = results.ws_backpressure_1mb;
    assert.equal(typeof closed, 'boolean');
    assert.ok(closed ? [1, 2, 3].includes(closedAt) : closedAt === null);
    const hooks = results.hooks_approval_retention;
    assert.equal(hooks.expected, 20);
    assert.ok(hooks.survived >= 0 && hooks.survived <= hooks.expected);
    const turns = results.outcome_signals_300;
    assert.equal(turns.expected, 300);
    assert.ok(turns.detected >= 0 && turns.detected <= turns.expected);
    const outcomes = results.verified_outcomes_600;
    assert.equal(outcomes.initial, 600);
    assert.ok(outcomes.duplicates >= 0 && outcomes.duplicates <= outcomes.initial);
    assert.ok(results.postfx_ladder_overload.tier);
    assert.ok(results.postfx_ladder_overload.deepestTier);
    assert.ok(Number.isInteger(results.postfx_ladder_overload.transitions));
    assert.ok(Number.isInteger(results.postfx_ladder_overload.windowMisses));
    const palette = results.palette_lut_500;
    assert.equal(palette.rows + palette.overflows, 500);
});

test('NFS CLI prints Markdown by default and writes the same JSON it prints', t => {
    const dir = mkdtempSync(join(process.env.CLAUDEVILLE_TEST_TMPDIR || tmpdir(), 'nfs-benchmark-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const out = join(dir, 'report.json');
    const cli = (...args) => execFileSync(process.execPath, [script, ...args], { encoding: 'utf8' });
    const only = '--only=attention_plates_300,canvas_pool_mask_500';
    const json = cli(only, '--json', `--out=${out}`);
    assert.equal(readFileSync(out, 'utf8'), json);
    const results = JSON.parse(json);
    assert.deepEqual(Object.keys(results), ['attention_plates_300', 'canvas_pool_mask_500']);
    assert.equal(results.attention_plates_300.beacons, 300);
    assert.ok(results.canvas_pool_mask_500.dirtyRects > 0);
    for (const { ms } of Object.values(results)) assert.ok(Number.isFinite(ms) && ms >= 0);
    const table = cli('--only=palette_lut_500');
    assert.match(table, /^\| Probe \| Measurements \|/);
    assert.match(table, /^\| palette_lut_500 \| .*overflows=\d+/m);
    assert.match(cli('--help'), /Usage: node scripts\/smoke\/nfs-benchmark\.mjs/);
});
