import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import { waitForExit } from '../smoke/support/isolated-server.mjs';
import { makeTempDir } from './support/tmp.mjs';

const require = createRequire(import.meta.url);

test('a failed listen exits with status 1', () => {
  const result = spawnSync(process.execPath, ['-e', `
    require('node:http').Server.prototype.listen = function () {
      this.emit('error', Object.assign(new Error('fixture'), { code: 'EADDRINUSE' }));
    };
    require('./claudeville/server.js').startServer();
  `], { cwd: fileURLToPath(new URL('../..', import.meta.url)), encoding: 'utf8', timeout: 5_000 });
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /already in use/);
});

test('server CLI starts and shuts down with no module type warnings', async t => {
  const home = makeTempDir('claudeville-server-boot-');
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const preload = path.join(home, 'ephemeral-port.cjs');
  const flushed = path.join(home, 'journal-flushed');
  // Keep the CLI entry point and its signal handlers active while isolating its fixed port.
  fs.writeFileSync(preload, `
    const spend = require(process.cwd() + '/claudeville/services/spendJournal');
    const create = spend.createSpendJournal;
    spend.createSpendJournal = options => {
      const journal = create(options);
      return { ...journal, async stop() {
        await new Promise(resolve => setTimeout(resolve, 30));
        await journal.stop();
        require('node:fs').writeFileSync(${JSON.stringify(flushed)}, 'done');
      } };
    };
    const { Server } = require('node:http');
    const listen = Server.prototype.listen;
    Server.prototype.listen = function (...args) {
      if (args[0] === 4000) {
        args[0] = 0;
        this.once('listening', () => process.send(this.address().port));
      }
      return listen.apply(this, args);
    };
  `);
  const child = spawn(process.execPath, ['--require', preload, 'claudeville/server.js'], {
    cwd: fileURLToPath(new URL('../..', import.meta.url)),
    env: {
      HOME: home,
      USERPROFILE: home,
      PATH: home,
      CLAUDEVILLE_DISABLE_GIT_ENRICHMENT: '1',
      CLAUDEVILLE_REPOSITORY_SCAN_ROOT: home,
    },
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
  });
  let stderr = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', chunk => { stderr += chunk; });
  const closed = once(child, 'close');
  try {
    const [port] = await Promise.race([
      once(child, 'message', { signal: AbortSignal.timeout(5_000) }),
      closed.then(([code, signal]) => assert.fail(`Server exited before listening (${code ?? signal}): ${stderr}`)),
    ]);
    assert.ok(port > 0 && port !== 4000);
    const response = await request(port, '/api/providers');
    assert.equal(response.status, 200);
    assert.ok(Array.isArray(JSON.parse(response.body).providers));
  } finally {
    child.kill('SIGTERM');
    if (!(await waitForExit(child, 3_000))) child.kill('SIGKILL');
    await closed;
  }
  assert.deepEqual(await closed, [0, null], stderr);
  assert.equal(fs.readFileSync(flushed, 'utf8'), 'done', 'SIGTERM waits for the spend journal');
  assert.doesNotMatch(stderr, /MODULE_TYPELESS_PACKAGE_JSON/);
});

function request(port, pathname, { method = 'GET', headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: pathname, method, headers }, (res) => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on('error', reject);
    req.setTimeout(2_000, () => req.destroy(new Error('Static request timed out')));
    req.end();
  });
}

test('text MIME and gzip variants preserve exact bodies, HEAD and strong validators', async (t) => {
  const root = makeTempDir('claudeville-server-static-');
  const originalHome = process.env.HOME;
  const originalGit = process.env.CLAUDEVILLE_DISABLE_GIT_ENRICHMENT;
  process.env.HOME = root;
  process.env.CLAUDEVILLE_DISABLE_GIT_ENRICHMENT = '1';
  const runtime = require('../../claudeville/server.js');
  const realRoot = fs.realpathSync(root);
  const server = http.createServer((req, res) => {
    runtime._staticTest.serveContainedFile(req, res, new URL(req.url, 'http://fixture'), { root, realRoot });
  });
  try {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    assert.notEqual(port, 4000);
    fs.writeFileSync(path.join(root, 'index.html'), 'fixture');
    for (const method of ['POST', 'PUT', 'DELETE']) {
      assert.equal((await request(port, '/', { method })).status, 405);
    }
    for (const [extension, mime, body] of [
      ['html', 'text/html; charset=utf-8', '<html><body>fixture</body></html>'],
      ['yaml', 'text/yaml; charset=utf-8', 'name: fixture\nvalue: 1\n'],
      ['yml', 'text/yaml; charset=utf-8', 'name: fixture\nvalue: 2\n'],
      ['svg', 'image/svg+xml', '<svg xmlns="http://www.w3.org/2000/svg"><path d="M0 0"/></svg>'],
      ['webmanifest', 'application/manifest+json; charset=utf-8', '{"name":"fixture","start_url":"/"}'],
      ['js', 'application/javascript; charset=utf-8', 'export const fixture = true;\n'],
      ['mjs', 'application/javascript; charset=utf-8', 'export const module = true;\n'],
      ['css', 'text/css; charset=utf-8', 'body { color: red; }\n'],
      ['json', 'application/json; charset=utf-8', '{"value":1}'],
    ]) {
      await t.test(extension, async () => {
        const file = path.join(root, `fixture.${extension}`);
        const source = Buffer.from(body);
        fs.writeFileSync(file, source);
        const identity = await request(port, `/fixture.${extension}`);
        const gzip = await request(port, `/fixture.${extension}`, { headers: { 'Accept-Encoding': 'gzip' } });
        assert.equal(identity.status, 200);
        assert.equal(gzip.status, 200);
        assert.equal(identity.headers['content-type'], mime);
        assert.equal(gzip.headers['content-type'], mime);
        assert.equal(identity.headers.vary, 'Accept-Encoding');
        assert.equal(gzip.headers.vary, 'Accept-Encoding');
        assert.equal(identity.headers['content-encoding'], undefined);
        assert.equal(gzip.headers['content-encoding'], 'gzip');
        assert.deepEqual(identity.body, source);
        assert.deepEqual(zlib.gunzipSync(gzip.body), source);
        assert.equal(Number(identity.headers['content-length']), source.length);
        assert.equal(Number(gzip.headers['content-length']), gzip.body.length);
        assert.notEqual(identity.headers.etag, gzip.headers.etag);
        assert.equal(identity.headers['cache-control'], 'no-cache');
        for (const compressed of [false, true]) {
          const response = compressed ? gzip : identity;
          const encodingHeaders = compressed ? { 'Accept-Encoding': 'gzip' } : {};
          const conditional = await request(port, `/fixture.${extension}`, { headers: { ...encodingHeaders, 'If-None-Match': response.headers.etag } });
          assert.equal(conditional.status, 304);
          assert.equal(conditional.body.length, 0);
          assert.equal(conditional.headers.etag, response.headers.etag);
          assert.equal(conditional.headers.vary, 'Accept-Encoding');
          const head = await request(port, `/fixture.${extension}`, { method: 'HEAD', headers: encodingHeaders });
          assert.equal(head.status, 200);
          assert.equal(head.body.length, 0);
          assert.equal(head.headers.etag, response.headers.etag);
          assert.equal(head.headers['content-length'], response.headers['content-length']);
        }
        const wrongVariant = await request(port, `/fixture.${extension}`, { headers: { 'Accept-Encoding': 'gzip', 'If-None-Match': identity.headers.etag } });
        assert.equal(wrongVariant.status, 200);
        const refused = await request(port, `/fixture.${extension}`, { headers: { 'Accept-Encoding': 'gzip;q=0, *;q=1' } });
        assert.equal(refused.headers['content-encoding'], undefined);
        assert.deepEqual(refused.body, source);

        const stat = fs.statSync(file);
        const replacement = Buffer.from(source);
        replacement[replacement.length - 1] ^= 1;
        fs.writeFileSync(file, replacement);
        fs.utimesSync(file, stat.atime, stat.mtime);
        const rewritten = await request(port, `/fixture.${extension}`, { headers: { 'If-None-Match': identity.headers.etag } });
        assert.equal(rewritten.status, 200, 'Same-size, same-mtime rewrites must not reuse stale strong validators');
        assert.notEqual(rewritten.headers.etag, identity.headers.etag);
        assert.deepEqual(rewritten.body, replacement);
      });
    }
    await t.test('warm module responses reuse source and gzip bytes, including conditional reads', async tt => {
      const file = path.join(root, 'cached.mjs');
      fs.writeFileSync(file, 'export default 1;');
      const read = tt.mock.method(fs.promises, 'readFile');
      const gzip = tt.mock.method(zlib, 'gzip');
      const headers = { 'Accept-Encoding': 'gzip' };
      const first = await request(port, '/cached.mjs', { headers });
      const warm = await request(port, '/cached.mjs?v=2', { headers });
      assert.deepEqual(warm.body, first.body);
      const unchanged = await request(port, '/cached.mjs', {
        headers: { ...headers, 'If-None-Match': first.headers.etag },
      });
      assert.equal(unchanged.status, 304);
      for (const response of [first, warm, unchanged]) {
        assert.equal(response.headers['x-content-type-options'], 'nosniff');
        assert.equal(response.headers['content-security-policy'], "frame-ancestors 'self'");
      }
      assert.equal(read.mock.callCount(), 1);
      assert.equal(gzip.mock.callCount(), 1);
      fs.writeFileSync(file, 'export default 22;');
      const changed = await request(port, '/cached.mjs', { headers });
      assert.equal(zlib.gunzipSync(changed.body).toString(), 'export default 22;');
      assert.notEqual(changed.headers.etag, first.headers.etag);
      assert.equal(read.mock.callCount(), 2);
      assert.equal(gzip.mock.callCount(), 2);
    });
    await t.test('the shared byte cap evicts older sprites before modules', async tt => {
      const module = path.join(root, 'warm.js');
      fs.writeFileSync(module, 'export default 1;');
      const options = { method: 'HEAD', headers: { 'Accept-Encoding': 'gzip' } };
      const read = tt.mock.method(fs.promises, 'readFile');
      await request(port, '/warm.js', options);
      for (const name of ['large-a.png', 'large-b.png']) {
        const file = path.join(root, name);
        fs.writeFileSync(file, '');
        fs.truncateSync(file, 9 * 1024 * 1024);
        await request(port, '/' + name, options);
      }
      await request(port, '/warm.js', options);
      await request(port, '/large-a.png', options);
      const reads = name => read.mock.calls.filter(call => path.basename(call.arguments[0]) === name).length;
      assert.equal(reads('warm.js'), 1);
      assert.equal(reads('large-a.png'), 2);
    });
    await t.test('invalid paths and symlink loops return 404 for files and directory indexes', async () => {
      assert.equal((await request(port, '/bad%00.js')).status, 404);
      assert.equal((await request(port, '/' + 'x'.repeat(512) + '.js')).status, 404);
      const directory = path.join(root, 'loop');
      fs.mkdirSync(directory);
      fs.symlinkSync('index.html', path.join(directory, 'index.html'));
      assert.equal((await request(port, '/loop/index.html')).status, 404);
      assert.equal((await request(port, '/loop/')).status, 404);
    });
    await t.test('versioned sprites remain immutable through a symlinked static root', async tt => {
      const { createHttpStatic } = require('../../claudeville/server/httpStatic');
      const physical = path.join(root, 'physical');
      const linked = path.join(root, 'linked');
      fs.mkdirSync(path.join(physical, 'assets', 'sprites'), { recursive: true });
      fs.writeFileSync(path.join(physical, 'assets', 'sprites', 'pixel.png'), 'sprite');
      fs.symlinkSync(physical, linked, 'junction');
      const files = createHttpStatic(linked);
      const linkedServer = http.createServer((req, res) =>
        files.handleStaticFile(req, res, new URL(req.url, 'http://fixture')));
      await new Promise(resolve => linkedServer.listen(0, '127.0.0.1', resolve));
      tt.after(() => new Promise(resolve => linkedServer.close(resolve)));
      const response = await request(linkedServer.address().port, '/assets/sprites/pixel.png?v=1');
      assert.equal(response.status, 200);
      assert.equal(response.headers['cache-control'], 'public, max-age=31536000, immutable');
    });
    await t.test('binary PNG stays uncompressed and versioned fonts remain immutable', async () => {
      const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
      fs.writeFileSync(path.join(root, 'fixture.png'), png);
      fs.writeFileSync(path.join(root, 'fixture.woff2'), Buffer.from('font fixture'));
      const response = await request(port, '/fixture.png?v=test', { headers: { 'Accept-Encoding': 'gzip' } });
      assert.equal(response.headers['content-type'], 'image/png');
      assert.equal(response.headers['content-encoding'], undefined);
      assert.equal(response.headers.vary, undefined);
      assert.deepEqual(response.body, png);
      const font = await request(port, '/fixture.woff2?v=test');
      assert.equal(font.headers['cache-control'], 'public, max-age=31536000, immutable');
      const unversioned = await request(port, '/fixture.woff2');
      assert.equal(unversioned.headers['cache-control'], 'no-cache');
    });
    await t.test('/m and /m/ serve the root index.html; other /m paths stay contained', async () => {
      const shell = Buffer.from('<!DOCTYPE html><title>shell</title>');
      fs.writeFileSync(path.join(root, 'index.html'), shell);
      for (const pathname of ['/', '/m', '/m/', '/m/?sim=1']) {
        const response = await request(port, pathname);
        assert.equal(response.status, 200, pathname);
        assert.equal(response.headers['content-type'].split(';')[0], 'text/html', pathname);
        assert.deepEqual(response.body, shell, pathname);
      }
      assert.equal((await request(port, '/m/index.html')).status, 404);
    });
    await t.test('SV-11: the production root serves the client and nothing else', async () => {
      const production = http.createServer((req, res) => {
        runtime._staticTest.handleStaticFile(req, res, new URL(req.url, 'http://fixture'));
      });
      await new Promise(resolve => production.listen(0, '127.0.0.1', resolve));
      try {
        const productionPort = production.address().port;
        assert.notEqual(productionPort, 4000);
        for (const pathname of [
          '/', '/m', '/m/', '/src/presentation/App.js', '/css/reset.css', '/assets/sprites/manifest.yaml',
          '/vendor/js-yaml.min.js', '/favicon.svg', '/favicon-alert.svg',
          '/icon-192.png', '/icon-512.png', '/manifest.webmanifest', '/m.webmanifest',
        ]) {
          assert.equal((await request(productionPort, pathname)).status, 200, pathname);
        }
        for (const pathname of [
          '/server.js', '/server/httpStatic.js', '/server/wsTransport.js',
          '/CLAUDE.md', '/adapters/claude.js', '/adapters/', '/services/usageQuota.js',
          '/%73erver.js', '/src/%2e%2e/server.js', '/src', '/assets', '/tools/model-roster.html',
          '/src/package.json', '/src/%70ackage.json',
        ]) {
          const response = await request(productionPort, pathname);
          assert.equal(response.status, 404, pathname);
          assert.equal(response.body.includes('require('), false, `${pathname} leaked source`);
        }
      } finally {
        await new Promise(resolve => production.close(resolve));
      }
      const allowed = runtime._staticTest.isClientStaticPath;
      assert.equal(allowed('index.html'), true);
      assert.equal(allowed('src/a.js'), true);
      assert.equal(allowed('tools/model-roster.html'), false);
      for (const blocked of [
        '', 'server.js', 'CLAUDE.md', 'notes.html', 'services/usageQuota.js', '../package.json', 'src',
        'src/package.json', 'src/config/package.json', 'assets/package.json/index.html',
      ]) {
        assert.equal(allowed(blocked), false, blocked);
      }
    });
  } finally {
    await new Promise(resolve => server.close(resolve));
    runtime.shutdownRuntime({ reason: 'static-test', exitProcess: false });
    if (originalHome === undefined) delete process.env.HOME; else process.env.HOME = originalHome;
    if (originalGit === undefined) delete process.env.CLAUDEVILLE_DISABLE_GIT_ENRICHMENT; else process.env.CLAUDEVILLE_DISABLE_GIT_ENRICHMENT = originalGit;
    fs.rmSync(root, { recursive: true, force: true });
  }
});
