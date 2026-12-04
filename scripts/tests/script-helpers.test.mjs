import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { delimiter, dirname, join } from 'node:path';
import test from 'node:test';
import cjsTemp from './support/tmp.cjs';
import * as esmTemp from './support/tmp.mjs';
import { fft, fftPlan, powerSpectrum, welch } from '../audio/lib/dsp.mjs';
import { sessionMetrics } from '../audio/metrics/session-metrics.mjs';
import { loadConfigExports, loadManifestIds } from '../world/config-loader.mjs';
import { MAP_SIZE } from '../../claudeville/src/config/constants.js';

test('both module formats share temp root and preserve the Git discovery ceiling', (t) => {
    const oldRoot = process.env.CLAUDEVILLE_TEST_TMPDIR;
    const oldCeiling = process.env.GIT_CEILING_DIRECTORIES;
    const root = esmTemp.makeTempDir('claudeville-temp-helper-');
    t.after(() => {
        if (oldRoot === undefined) delete process.env.CLAUDEVILLE_TEST_TMPDIR;
        else process.env.CLAUDEVILLE_TEST_TMPDIR = oldRoot;
        if (oldCeiling === undefined) delete process.env.GIT_CEILING_DIRECTORIES;
        else process.env.GIT_CEILING_DIRECTORIES = oldCeiling;
        rmSync(root, { recursive: true, force: true });
    });
    const tempRoot = join(root, 'fixtures');
    process.env.CLAUDEVILLE_TEST_TMPDIR = tempRoot;
    process.env.GIT_CEILING_DIRECTORIES = root;
    assert.equal(cjsTemp.tempRoot(), tempRoot);
    assert.equal(esmTemp.tempRoot(), tempRoot);
    assert.equal(dirname(cjsTemp.makeTempDir('cjs-')), tempRoot);
    assert.equal(dirname(esmTemp.makeTempDir('esm-')), tempRoot);
    assert.equal(process.env.GIT_CEILING_DIRECTORIES, [root, tempRoot].join(delimiter));
});

test('world config loads named exports and all manifest groups, including atlas IDs', async () => {
    const path = 'claudeville/src/config/constants.js';
    assert.deepEqual(await loadConfigExports(path, ['MAP_SIZE']), { MAP_SIZE });
    await assert.rejects(loadConfigExports(path, ['MISSING']), /Missing export MISSING/);
    const ids = await loadManifestIds();
    assert.ok(ids.has('building.forge'));
    assert.ok(ids.has('world-pilot'));
    assert.ok(ids.has('lut.light-ramp.command'));
});

test('the shared FFT agrees with the Hann-windowed PSD and inverts complex samples', () => {
    const samples = Float64Array.of(1, 0, -1, 0, 1, 0, -1, 0);
    const spectrum = powerSpectrum(samples, 0, fftPlan(samples.length));
    const averaged = welch([samples], { n: samples.length });
    assert.equal(spectrum.indexOf(Math.max(...spectrum)), 2);
    averaged.forEach((power, i) => assert.ok(Math.abs(power - spectrum[i]) < 1e-12));

    const re = samples.slice();
    const im = Float64Array.of(0, 1, 0, -1, 0, 1, 0, -1);
    const imaginary = im.slice();
    fft(re, im);
    fft(re, im, true);
    re.forEach((sample, i) => assert.ok(Math.abs(sample - samples[i]) < 1e-12));
    im.forEach((sample, i) => assert.ok(Math.abs(sample - imaginary[i]) < 1e-12));
});

test('session metrics analyze pitch when the program contains an onset', () => {
    const rate = 16000;
    const samples = new Float32Array(rate * 3);
    for (let i = rate / 2; i < rate; i++) samples[i] = 0.25 * Math.sin(2 * Math.PI * 440 * i / rate);
    assert.ok(sessionMetrics(samples, samples, rate).onsetTimes.length > 0);
});
