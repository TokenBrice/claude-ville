import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { makeTempDir } from './support/tmp.mjs';
import './support/adapter-fixture-env.cjs';
import { normalizeReasoningEffort } from '../../claudeville/src/presentation/shared/ModelVisualIdentity.js';
import { oklabToSrgb, srgbToOklab } from '../../claudeville/src/domain/utils/PaletteSwap.js';

const require = createRequire(import.meta.url);
const changelogPath = fileURLToPath(new URL('../../CHANGELOG.md', import.meta.url));

function get(port, path, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port, path, headers, agent: false }, (res) => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
      res.on('error', reject);
    });
    req.setTimeout(2_000, () => req.destroy(new Error(`${path} timed out`)));
    req.on('error', reject);
  });
}

test('matched portraits follow live turn transitions unless a valid mood overrides them', async t => {
  const { createPortraitRoutes } = require('../../claudeville/server/portraitRoutes');
  const renderer = require('../../claudeville/services/portraitRenderer');
  const render = t.mock.method(renderer, 'renderAgentPortrait');
  const session = { sessionId: 'claude-portrait', provider: 'claude', model: 'claude-opus-5-5', status: 'active' };
  const routes = createPortraitRoutes({ getLiveSessionsForPortrait: () => [session], getCachedTeams: () => [] });
  const server = http.createServer((req, res) => routes.handleGetPortrait(req, res, new URL(req.url, 'http://fixture')));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));

  const portrait = async (query = '') => {
    const response = await get(server.address().port, '/api/portrait?sessionId=claude-portrait' + query);
    assert.equal(response.status, 200);
    assert.equal(response.headers['x-claudeville-identity'], 'matched');
    return render.mock.calls.at(-1).arguments[0];
  };
  session.turnState = 'working';
  assert.equal((await portrait()).status, 'working');
  session.turnState = 'tool_pending';
  session.waitReason = 'approval';
  assert.equal((await portrait()).status, 'waiting_on_user');
  const done = await portrait('&mood=done');
  assert.equal(done.mood, 'done');
  assert.equal(Object.hasOwn(done, 'status'), false);
  session.turnState = 'awaiting_input';
  session.waitReason = null;
  assert.equal((await portrait('&mood=invalid')).status, 'completed');
  const blocked = await portrait('&mood=blocked');
  assert.equal(blocked.mood, 'blocked');
  assert.equal(Object.hasOwn(blocked, 'status'), false);
});

test('local HTTP route contracts', async (t) => {
  const home = makeTempDir('claudeville-server-http-');
  const originalHome = process.env.HOME;
  const originalGit = process.env.CLAUDEVILLE_DISABLE_GIT_ENRICHMENT;
  process.env.HOME = home;
  process.env.CLAUDEVILLE_DISABLE_GIT_ENRICHMENT = '1';
  const { promise: bootstrapped, resolve: finishBootstrap } = Promise.withResolvers();
  t.mock.method(require('../../claudeville/services/usageQuota.js'), 'init', finishBootstrap);
  const startupLog = t.mock.method(console, 'log', () => {});
  const runtime = require('../../claudeville/server.js');
  const listen = http.Server.prototype.listen;
  const redirect = t.mock.method(http.Server.prototype, 'listen', function (port, ...args) {
    assert.equal(port, 4000);
    return listen.call(this, 0, ...args);
  });
  const server = runtime.startServer();
  redirect.mock.restore();
  t.after(async () => {
    const closed = server.listening ? once(server, 'close') : null;
    runtime.shutdownRuntime({ reason: 'http-test', exitProcess: false });
    await closed;
    if (originalHome === undefined) delete process.env.HOME; else process.env.HOME = originalHome;
    if (originalGit === undefined) delete process.env.CLAUDEVILLE_DISABLE_GIT_ENRICHMENT; else process.env.CLAUDEVILLE_DISABLE_GIT_ENRICHMENT = originalGit;
    fs.rmSync(home, { recursive: true, force: true });
  });
  await once(server, 'listening');
  const port = server.address().port;

  await t.test('startup stats report the configured watch path count', async () => {
    await bootstrapped;
    const lines = startupLog.mock.calls.map(call => call.arguments[0]);
    const start = lines.indexOf('  Startup stats:');
    assert.ok(start >= 0);
    assert.match(lines[start + 1], /^    - Watch paths configured: \d+$/);
    assert.equal(lines[start + 2], '');
  });

  await t.test('daily spend is read-only, dated, and as local as the other routes', async () => {
    const today = await get(port, '/api/spend');
    assert.equal(today.status, 200);
    assert.equal(today.headers['x-content-type-options'], 'nosniff');
    const { date, day } = JSON.parse(today.body);
    assert.match(date, /^\d{4}-\d{2}-\d{2}$/);
    assert.deepEqual([day.tokens, day.cost, day.jobs], [0, 0, []]);
    assert.ok(day.coverageSince > 0);
    assert.deepEqual(JSON.parse((await get(port, '/api/spend?date=2020-01-01')).body), { date: '2020-01-01', day: null, dates: [] });
    assert.equal((await get(port, '/api/spend?date=../x')).status, 400);
    assert.equal((await get(port, '/api/spend', { Host: 'example.test' })).status, 421);
    assert.equal((await get(port, '/api/spend', { Origin: 'http://example.test' })).status, 403);
    assert.equal((await fetch(`http://127.0.0.1:${port}/api/spend`, { method: 'POST' })).status, 405);
  });

  await t.test('every registered API path rejects unsupported methods', async () => {
    for (const [method, route] of [['POST', 'sessions'], ['GET', 'session-details'], ['HEAD', 'teams'], ['PUT', 'usage']]) {
      const response = await fetch(`http://127.0.0.1:${port}/api/${route}`, { method });
      assert.equal(response.status, 405, `${method} ${route}`);
      assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
      await response.arrayBuffer();
    }
  });

  await t.test('static routes hide source Markdown and serve client assets', async () => {
    const { isClientStaticPath } = require('../../claudeville/server/httpStatic.js');
    assert.equal(isClientStaticPath('src/notes.Md'), false);
    for (const pathname of [
      '/src/presentation/character-mode/README.md',
      '/src/presentation/shared/README%2Emd?v=1',
    ]) {
      assert.equal((await get(port, pathname)).status, 404, pathname);
    }
    for (const pathname of ['/src/presentation/App.js', '/src/config/models.json', '/css/reset.css', '/icon-192.png']) {
      assert.equal((await get(port, pathname)).status, 200, pathname);
    }
  });

  await t.test('changelog negotiates gzip and caches the source by mtime and size', async (tt) => {
    const read = fs.readFileSync;
    const stat = fs.statSync;
    let content = '# Changelog\n\nFirst release\n';
    let mtimeMs = 123;
    let reads = 0;
    tt.mock.method(fs, 'statSync', (path, ...args) => path === changelogPath
      ? { mtimeMs, size: Buffer.byteLength(content) }
      : stat(path, ...args));
    tt.mock.method(fs, 'readFileSync', (path, ...args) => {
      if (path !== changelogPath) return read(path, ...args);
      reads++;
      return Buffer.from(content);
    });
    const identity = await get(port, '/api/changelog');
    assert.equal(identity.headers['x-content-type-options'], 'nosniff');
    assert.equal(identity.status, 200);
    assert.equal(identity.headers['content-type'], 'text/plain; charset=utf-8');
    assert.equal(identity.headers.vary, 'Accept-Encoding');
    assert.equal(identity.body.toString(), content);
    const alias = await get(port, '/CHANGELOG.md');
    assert.equal(alias.status, 200);
    assert.deepEqual(alias.body, identity.body);
    const gzip = await get(port, '/api/changelog', { 'Accept-Encoding': 'br, gzip ;q=0.8' });
    assert.equal(gzip.status, 200);
    assert.equal(gzip.headers.vary, 'Accept-Encoding');
    assert.equal(gzip.headers['content-encoding'], 'gzip');
    assert.deepEqual(gunzipSync(gzip.body), identity.body);
    const refused = await get(port, '/api/changelog', { 'Accept-Encoding': 'gzip;q=0., *;q=1' });
    assert.equal(refused.headers['content-encoding'], undefined);
    assert.deepEqual(refused.body, identity.body);
    assert.equal(reads, 1);

    mtimeMs++;
    content = content.replace('First', 'Other');
    const rewritten = await get(port, '/api/changelog', { 'Accept-Encoding': 'gzip' });
    assert.equal(gunzipSync(rewritten.body).toString(), content);
    content += 'New entry\n';
    assert.equal((await get(port, '/api/changelog')).body.toString(), content);
    assert.equal(reads, 3);
  });

  await t.test('forcing a sessions scan requires the exact opt-in header', async () => {
    const pathname = '/api/sessions?force=1';
    const dirty = async () => JSON.parse((await get(port, '/api/perf')).body).dirty;
    assert.equal((await get(port, '/api/sessions')).status, 200);
    const before = await dirty();
    assert.equal((await get(port, pathname)).status, 200);
    assert.equal((await get(port, pathname, { 'X-ClaudeVille-Request': '0' })).status, 200);
    assert.equal((await dirty()).generation, before.generation);
    assert.equal((await get(port, pathname, { 'X-ClaudeVille-Request': '1' })).status, 200);
    const after = await dirty();
    assert.equal(after.generation, before.generation + 1);
    assert.equal(after.last.reason, 'explicit-api-force');
  });

  await t.test('async route failures send JSON before headers and close partial responses', async (tt) => {
    const errors = tt.mock.method(console, 'error', () => {});
    const injectError = (req, res) => {
      if (req.url === '/api/weather?partial') res.writeHead(200);
      res.setHeader = () => { throw new Error('injected async route rejection'); };
    };
    server.prependListener('request', injectError);
    try {
      const failed = await get(port, '/api/weather');
      assert.equal(failed.status, 500);
      assert.deepEqual(JSON.parse(failed.body), { error: 'Internal Server Error' });
      await assert.rejects(get(port, '/api/weather?partial'), { code: 'ECONNRESET' });
      assert.equal(errors.mock.callCount(), 2);
    } finally {
      server.off('request', injectError);
    }
    assert.equal((await get(port, '/api/weather')).status, 200);
  });

  await t.test('a JSON body keeps characters split across chunks and is limited in bytes', async () => {
    const { readJsonBody } = require('../../claudeville/server/httpStatic.js');
    const read = (chunks) => {
      const req = new EventEmitter();
      const res = { setHeader() {}, writeHead(status) { this.status = status; }, end() {} };
      let value;
      const done = readJsonBody(req, res, (body) => { value = body; });
      for (const chunk of chunks) req.emit('data', chunk);
      req.emit('end');
      return done.then(() => ({ status: res.status, value }));
    };
    const body = Buffer.from(JSON.stringify({ text: 'é€🏰' }));
    assert.deepEqual((await read([...body].map(byte => Buffer.from([byte])))).value, { text: 'é€🏰' });
    assert.deepEqual((await read([])).value, {});

    const limit = 256 * 1024;
    const sized = bytes => Buffer.from(`"${'é'.repeat((bytes - 2) / 2)}"`);
    assert.equal((await read([sized(limit)])).value.length, (limit - 2) / 2);
    assert.equal((await read([sized(limit), Buffer.from(' ')])).status, 413);
    assert.equal((await read([Buffer.from('{')])).status, 400);
  });

  await t.test('oversize uploads return 413 before EOF and aborted readers settle', async () => {
    const { readJsonBody } = require('../../claudeville/server/httpStatic.js');
    for (const event of ['aborted', 'close', 'error']) {
      const req = new EventEmitter();
      const res = { destroyed: true };
      const done = readJsonBody(req, res, () => assert.fail('accepted a partial body'));
      req.emit('data', Buffer.from('{'));
      req.emit(event, new Error('disconnected'));
      await done;
      assert.equal(req.listenerCount('data'), 0);
      assert.equal(req.listenerCount('end'), 0);
    }
    for (const declared of [true, false]) {
      const response = await new Promise((resolve, reject) => {
        const req = http.request({
          host: '127.0.0.1', port, path: '/api/session-details', method: 'POST',
          headers: declared ? { 'Content-Length': 300_000 } : {},
        }, res => {
          res.resume();
          res.on('end', () => { resolve(res); req.destroy(); });
        });
        req.on('error', reject);
        req.setTimeout(2000, () => req.destroy(new Error('waited for EOF')));
        req.write(Buffer.alloc(declared ? 1 : 256 * 1024 + 1));
      });
      assert.equal(response.statusCode, 413);
      assert.equal(response.headers.connection, 'close');
    }
  });

  await t.test('session details reject a null JSON body', async () => {
    const response = await fetch(`http://127.0.0.1:${port}/api/session-details`, { method: 'POST', body: 'null' });
    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), { error: 'invalid JSON body' });
  });

  await t.test('a throw in the focus JSON callback returns a 500 without stopping the server', async (tt) => {
    const tokenPath = path.join(home, 'focus-token');
    fs.writeFileSync(tokenPath, 'focus-fixture-token', { mode: 0o600 });
    const originalTokenPath = process.env.CLAUDEVILLE_HOBOTNICA_TOKEN_FILE;
    process.env.CLAUDEVILLE_HOBOTNICA_TOKEN_FILE = tokenPath;
    tt.after(() => {
      if (originalTokenPath === undefined) delete process.env.CLAUDEVILLE_HOBOTNICA_TOKEN_FILE;
      else process.env.CLAUDEVILLE_HOBOTNICA_TOKEN_FILE = originalTokenPath;
    });

    const { hobotnicaPush } = require('../../claudeville/adapters/hobotnicaPush');
    const injected = new Error('injected focus resolution failure');
    const resolveId = tt.mock.method(hobotnicaPush, 'resolveCanonicalId', () => { throw injected; });
    const errors = tt.mock.method(console, 'error', () => {});
    const postFocus = () => fetch(`http://127.0.0.1:${port}/api/focus`, {
      method: 'POST',
      headers: { Authorization: 'Bearer focus-fixture-token', 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId: 'focus-fixture-session' }),
      signal: AbortSignal.timeout(2_000),
    });

    const response = await postFocus();
    assert.equal(response.status, 500);
    assert.deepEqual(await response.json(), { error: 'Internal Server Error' });
    assert.equal(resolveId.mock.callCount(), 1);
    assert.deepEqual(errors.mock.calls.map(call => call.arguments), [['[HTTP] POST /api/focus failed:', injected]]);

    resolveId.mock.restore();
    const recovered = await postFocus();
    assert.equal(recovered.status, 200);
    assert.equal((await recovered.json()).sessionId, 'focus-fixture-session');
  });
});

test('focus relay rejects unsafe tokens and replies once on request failure or premature close', t => {
  const { createHobotnicaBridge } = require('../../claudeville/server/hobotnicaBridge');
  const home = makeTempDir('claudeville-focus-');
  const original = process.env.CLAUDEVILLE_HOBOTNICA_TOKEN_FILE;
  const file = path.join(home, 'token');
  process.env.CLAUDEVILLE_HOBOTNICA_TOKEN_FILE = file;
  t.after(() => {
    fs.rmSync(home, { recursive: true, force: true });
    if (original === undefined) delete process.env.CLAUDEVILLE_HOBOTNICA_TOKEN_FILE;
    else process.env.CLAUDEVILLE_HOBOTNICA_TOKEN_FILE = original;
  });
  let now = 1_000;
  t.mock.method(Date, 'now', () => now);
  const replies = [];
  const bridge = createHobotnicaBridge({ loopbackHost: '127.0.0.1', wsSend: (_, data) => replies.push(data) });
  const socket = { writable: true };
  const relay = () => bridge.handleWsFocusExternal(socket, { threadId: 'fixture' });
  const request = t.mock.method(http, 'request', () => { throw new Error('fixture failure'); });
  for (const token of ['first\nsecond', 'bad\ttoken', 'non-ascii-ø']) {
    fs.writeFileSync(file, token, { mode: 0o600 });
    relay();
    assert.equal(replies.pop().reason, 'unconfigured');
  }
  assert.equal(request.mock.callCount(), 0);
  fs.writeFileSync(file, 'fixture-token\n');
  relay();
  assert.equal(replies.pop().reason, 'unreachable');
  assert.equal(socket._cvFocusExternalInFlight, false);

  const pending = [];
  request.mock.mockImplementation(() => {
    const req = Object.assign(new EventEmitter(), { setTimeout() {}, end() {} });
    pending.push(req);
    return req;
  });
  now += 501;
  relay();
  pending[0].emit('close');
  assert.equal(replies.pop().reason, 'unreachable');
  now += 501;
  relay();
  pending[0].emit('error', new Error('late'));
  assert.equal(socket._cvFocusExternalInFlight, true);
  pending[1].emit('error', new Error('unreachable'));
  pending[1].emit('close');
  assert.equal(socket._cvFocusExternalInFlight, false);
  assert.deepEqual(replies.map(reply => reply.reason), ['unreachable']);
});
