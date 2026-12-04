import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { delimiter, dirname, join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { PNG } from 'pngjs';
import cjsTemp from './support/tmp.cjs';
import * as esmTemp from './support/tmp.mjs';
import { fft, fftPlan, powerSpectrum, welch } from '../audio/lib/dsp.mjs';
import { sessionMetrics } from '../audio/metrics/session-metrics.mjs';
import { loadConfigExports, loadManifestIds } from '../world/config-loader.mjs';
import { MAP_SIZE } from '../../claudeville/src/config/constants.js';
import { ART_RAMPS } from '../../claudeville/src/config/artPalette.js';
import { hexToRgb } from '../sprites/lib/color.mjs';
import { WsTestClient } from '../smoke/support/ws-test-client.mjs';
import { withPixelDocument } from './support/canvas-pixel-fixture.mjs';
import { installFolioGlobals } from './support/dashboard-folio-dom.mjs';
import { installHarborDom } from './support/harbor-dom-fixture.mjs';
import { DashboardRenderer } from '../../claudeville/src/presentation/dashboard-mode/DashboardRenderer.js';

function scriptFixture(t, scripts) {
    const repo = fileURLToPath(new URL('../..', import.meta.url));
    const root = esmTemp.makeTempDir('claudeville-script-helper-');
    t.after(() => rmSync(root, { recursive: true, force: true }));
    for (const script of scripts) {
        mkdirSync(dirname(join(root, script)), { recursive: true });
        copyFileSync(join(repo, script), join(root, script));
    }
    return { root, repo };
}

test('WebSocket upgrade rejects a malformed HTTP 101 status token and closes the socket', async t => {
    const server = createServer(socket => {
        socket.once('data', () => socket.write('HTTP/1.1 101oops\r\n\r\n'));
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const client = new WsTestClient(server.address().port, 2000);
    t.after(() => {
        client.close();
        return new Promise(resolve => server.close(resolve));
    });
    const connected = client.connect();
    await assert.rejects(connected, /WebSocket upgrade returned HTTP unknown/);
    assert.equal(client.handshakeComplete, false);
    assert.equal(client.socket.destroyed, true);
});

for (const [signal, recipient] of [['SIGTERM', 'runner'], ['SIGTERM', 'active child'], ['SIGINT', 'runner']]) {
    test(`unit runner stops before the serial lane after ${signal} to the ${recipient}`, { timeout: 15000 }, async t => {
        const script = 'scripts/tests/run-unit.mjs';
        const { root, repo } = scriptFixture(t, [script]);
        const testDir = dirname(script);
        for (const name of readdirSync(join(repo, testDir))) {
            if (name.endsWith('.test.mjs')) writeFileSync(join(root, testDir, name), '');
        }
        const parallel = join(testDir, 'script-helpers.test.mjs');
        const serial = join(testDir, 'agent-hooks.test.mjs');
        writeFileSync(join(root, parallel), `
            import { renameSync, writeFileSync } from 'node:fs';
            import { setTimeout } from 'node:timers/promises';
            writeFileSync('parallel.pid.tmp', String(process.ppid));
            renameSync('parallel.pid.tmp', 'parallel.pid');
            await setTimeout(4000);
        `);
        writeFileSync(join(root, serial), `
            import { writeFileSync } from 'node:fs';
            writeFileSync('serial.started', '');
        `);
        const alias = 'parallel-link.mjs';
        symlinkSync(join(root, parallel), join(root, alias));
        const env = { ...process.env };
        delete env.NODE_TEST_CONTEXT;
        const runner = spawn(process.execPath, [script, alias, serial], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] });
        t.after(() => runner.kill('SIGKILL'));
        let output = '';
        runner.stdout.setEncoding('utf8').on('data', chunk => { output += chunk; });
        runner.stderr.setEncoding('utf8').on('data', chunk => { output += chunk; });
        const closed = once(runner, 'close');
        const marker = join(root, 'parallel.pid');
        const deadline = AbortSignal.timeout(5000);
        while (!existsSync(marker) && runner.exitCode === null && runner.signalCode === null) {
            await delay(10, undefined, { signal: deadline });
        }
        assert.ok(existsSync(marker), output);
        const activePid = Number(readFileSync(marker, 'utf8'));
        assert.ok(Number.isSafeInteger(activePid) && activePid > 0);
        const pid = recipient === 'runner' ? runner.pid : activePid;
        assert.equal(process.kill(pid, signal), true);
        const [code, runnerSignal] = await closed;
        assert.equal(runnerSignal, null, output);
        assert.ok(code > 0, output);
        assert.ok(output.includes(`Unit tests (parallel) terminated by ${signal}`), output);
        assert.doesNotMatch(output, /Unit tests \(serial\)/);
        assert.equal(existsSync(join(root, 'serial.started')), false);
    });
}

test('DOM fixtures restore seeded global descriptors even when setup throws', async t => {
    const keys = ['window', 'document', 'Node', 'HTMLElement'];
    const originals = keys.map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]);
    t.after(() => {
        for (const [key, descriptor] of originals) {
            if (descriptor) Object.defineProperty(globalThis, key, descriptor);
            else delete globalThis[key];
        }
    });
    const window = new EventTarget();
    Object.defineProperty(globalThis, 'window', { configurable: true, get: () => window });
    Object.defineProperty(globalThis, 'document', { configurable: true, enumerable: true, value: undefined });
    const seeded = keys.map(key => Object.getOwnPropertyDescriptor(globalThis, key));
    const assertRestored = () => {
        assert.deepEqual(keys.map(key => Object.getOwnPropertyDescriptor(globalThis, key)), seeded);
        assert.equal(globalThis.window, window);
    };
    const failure = new Error('fixture constructor failed');

    await t.test('dashboard folio', subtest => {
        installFolioGlobals(subtest, {
            window: new EventTarget(),
            document: { getElementById() { throw failure; } },
            Node: class {},
        });
        assert.throws(() => new DashboardRenderer({ agents: new Map() }), failure);
    });
    assertRestored();

    assert.throws(() => withPixelDocument(doc => {
        assert.equal(globalThis.document, doc);
        throw failure;
    }), failure);
    assertRestored();

    await t.test('harbor', subtest => {
        subtest.after(installHarborDom());
        assert.equal(typeof globalThis.document.createElement, 'function');
    });
    assertRestored();
});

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

test('object candidate CLI snaps a single mocked frame to the requested palette', t => {
    const script = 'scripts/sprites/generate-object-candidates.mjs';
    const { root, repo } = scriptFixture(t, [script, 'scripts/sprites/pixellab-rest.mjs', 'scripts/sprites/pixellab-spend.mjs']);
    for (const dependency of ['node_modules', 'claudeville', 'scripts/sprites/lib', 'scripts/sprites/manifest-utils.mjs']) {
        symlinkSync(join(repo, dependency), join(root, dependency));
    }
    writeFileSync(join(root, '.dev.vars'), 'PIXELLAB_API_TOKEN=fixture-token\n');
    const raw = PNG.sync.write({
        width: 4,
        height: 1,
        data: Buffer.from([52, 142, 53, 255, 151, 80, 41, 255, 0, 0, 0, 255, 255, 0, 255, 0]),
    });
    const mockFetch = `
        globalThis.fetch = async (url) => {
            switch (url) {
                case 'https://api.pixellab.ai/v2/balance':
                    return Response.json({ subscription: { generations: 1000 } });
                case 'https://api.pixellab.ai/v2/objects/fixture':
                    return Response.json({ status: 'review', frame_urls: ['https://fixture.invalid/frame.png'] });
                case 'https://fixture.invalid/frame.png':
                    return new Response(Buffer.from('${raw.toString('base64')}', 'base64'));
                default:
                    throw new Error('Unexpected mocked URL: ' + url);
            }
        };
    `;
    execFileSync(process.execPath, [
        '--import', `data:text/javascript,${encodeURIComponent(mockFetch)}`, script,
        '--name=fixture', '--object-id=fixture', '--leaf=foliage:2', '--wood=timber:2',
    ], { cwd: root, timeout: 5000 });

    const output = join(root, 'output/object-candidates/fixture');
    const snapped = PNG.sync.read(readFileSync(join(output, 'candidate-0.c1.png')));
    assert.deepEqual([...snapped.data], [
        ...hexToRgb(ART_RAMPS.foliage[2]), 255,
        ...hexToRgb(ART_RAMPS.timber[2]), 255,
        ...hexToRgb(ART_RAMPS.foliageDeep[0]), 255,
        0, 0, 0, 0,
    ]);
    assert.equal(PNG.sync.read(readFileSync(join(output, 'review-2x.png'))).height, 20);
});

test('the P3 and DPR check commands enter their CLI paths through symlinks', t => {
    const p3 = 'scripts/world/generate-p3-variants.mjs';
    const dpr = 'scripts/smoke/support/dpr-checks.mjs';
    const { root, repo } = scriptFixture(t, [p3, dpr]);
    mkdirSync(join(root, 'claudeville/src/config'), { recursive: true });
    symlinkSync(join(repo, 'claudeville/src/presentation'), join(root, 'claudeville/src/presentation'));
    writeFileSync(join(root, 'claudeville/src/config/p3Variants.js'), '// stale\n');
    writeFileSync(join(root, 'scripts/smoke/support/chromium.mjs'), 'export function launchChromium() {}');
    writeFileSync(join(root, 'scripts/smoke/support/isolated-server.mjs'),
        'export function startIsolatedServer() { throw new Error("DPR CLI reached the server startup"); }');

    for (const [script, expected] of [[p3, /p3Variants\.js is stale/], [dpr, /DPR CLI reached the server startup/]]) {
        const link = `${script}.link.mjs`;
        symlinkSync(join(root, script), join(root, link));
        const result = spawnSync(process.execPath, [link, '--check'], { cwd: root, encoding: 'utf8' });
        assert.ifError(result.error);
        assert.equal(result.status, 1, result.stderr);
        assert.match(result.stderr, expected);
    }

    // Importing generate-p3-variants.mjs as a module must not overwrite p3Variants.js.
    const importResult = spawnSync(
        process.execPath,
        ['--input-type=module', '-e', `await import(${JSON.stringify(join(root, p3))});`],
        { cwd: root, encoding: 'utf8' },
    );
    assert.ifError(importResult.error);
    assert.equal(importResult.status, 0, importResult.stderr);
    assert.equal(readFileSync(join(root, 'claudeville/src/config/p3Variants.js'), 'utf8'), '// stale\n');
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
