import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { makeTempDir } from './support/tmp.mjs';
import './support/adapter-fixture-env.cjs';

const require = createRequire(import.meta.url);
const {
    GEMINI_API_URL,
    ILLUMINATOR_MODEL,
    IlluminatorError,
    MAX_IMAGE_BYTES,
    SAFE_PLATE_ID_RE,
    createIlluminatorService,
} = require('../../claudeville/services/illuminatorService.js');
const { createIlluminatorRoutes } = require('../../claudeville/server/illuminatorRoutes.js');
const { sendError } = require('../../claudeville/server/httpStatic.js');

// Valid 1x1 transparent PNG bytes.
const TINY_PNG = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
    'base64',
);

function startRouteServer(service) {
    const routes = createIlluminatorRoutes({ service });
    const getMap = new Map([
        ['/api/illuminator/status', routes.handleGetStatus],
        ['/api/illuminator/plates', routes.handleGetPlates],
        ['/api/illuminator/plate', routes.handleGetPlate],
    ]);
    const postMap = new Map([
        ['/api/illuminator/config', routes.handlePostConfig],
        ['/api/illuminator/generate', routes.handlePostGenerate],
        ['/api/illuminator/delete', routes.handlePostDelete],
    ]);
    const server = http.createServer((req, res) => {
        const parsedUrl = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`);
        const handler = req.method === 'POST'
            ? postMap.get(parsedUrl.pathname)
            : (req.method === 'GET' || req.method === 'HEAD' ? getMap.get(parsedUrl.pathname) : null);
        if (!handler) {
            if (getMap.has(parsedUrl.pathname) || postMap.has(parsedUrl.pathname)) {
                return sendError(res, 405, 'Method Not Allowed');
            }
            return sendError(res, 404, 'Not Found');
        }
        return Promise.resolve().then(() => handler(req, res, parsedUrl));
    });
    return server;
}

function httpRequest(port, pathname, { method = 'GET', body = null, headers = {} } = {}) {
    return new Promise((resolve, reject) => {
        const reqHeaders = { Host: `127.0.0.1:${port}`, ...headers };
        let payload = null;
        if (body !== null) {
            payload = typeof body === 'string' ? body : JSON.stringify(body);
            reqHeaders['Content-Type'] = 'application/json';
            reqHeaders['Content-Length'] = Buffer.byteLength(payload);
        }
        const req = http.request({ host: '127.0.0.1', port, path: pathname, method, headers: reqHeaders }, (res) => {
            const chunks = [];
            res.on('data', chunk => chunks.push(chunk));
            res.on('end', () => resolve({
                status: res.statusCode,
                headers: res.headers,
                body: Buffer.concat(chunks),
            }));
        });
        req.setTimeout(3000, () => req.destroy(new Error(`Request timed out: ${method} ${pathname}`)));
        req.on('error', reject);
        req.end(payload);
    });
}

function makeStreamingJsonResponse(obj, { status = 200, headers = {} } = {}) {
    const raw = Buffer.from(JSON.stringify(obj), 'utf8');
    return {
        ok: status >= 200 && status < 300,
        status,
        headers: {
            get(name) {
                const key = String(name).toLowerCase();
                if (key === 'content-length') return String(raw.length);
                return headers[key] ?? null;
            },
        },
        body: {
            async *[Symbol.asyncIterator]() {
                yield raw.subarray(0, Math.floor(raw.length / 2));
                yield raw.subarray(Math.floor(raw.length / 2));
            },
            async cancel() {},
        },
    };
}

function validSceneBody(overrides = {}) {
    return {
        dateKey: '2026-11-19',
        style: 'woodcut',
        season: 'autumn',
        sky: 'rain',
        arc: 'release_day',
        counts: {
            commits: 4,
            pushes: 2,
            releases: 1,
            mends: 1,
            errors: 0,
            compactions: 1,
            councils: 0,
            hoursActive: 6,
        },
        cast: ['agent.claude.opus', 'agent.gemini.neon'],
        ...overrides,
    };
}

test('illuminator routes: offline by default, key hygiene 0600, zero-PII firewall, generation, plate store, and deletion', async (t) => {
    const baseDir = makeTempDir('claudeville-illuminator-');
    t.after(() => fs.rmSync(baseDir, { recursive: true, force: true }));

    const fetchCalls = [];
    const fetchImpl = async (url, options) => {
        fetchCalls.push({ url, options });
        return makeStreamingJsonResponse({
            candidates: [{
                content: {
                    parts: [{
                        inlineData: {
                            mimeType: 'image/png',
                            data: TINY_PNG.toString('base64'),
                        },
                    }],
                },
            }],
        });
    };

    const service = createIlluminatorService({ baseDir, env: {}, fetchImpl });
    const server = startRouteServer(service);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise(resolve => server.close(resolve)));
    const port = server.address().port;

    // 1. Offline by default — zero outbound calls.
    const status0 = await httpRequest(port, '/api/illuminator/status');
    assert.equal(status0.status, 200);
    assert.deepEqual(JSON.parse(status0.body), {
        configured: false,
        keySource: 'none',
        model: ILLUMINATOR_MODEL,
        plateCount: 0,
        busy: false,
    });

    const genOffline = await httpRequest(port, '/api/illuminator/generate', {
        method: 'POST',
        body: validSceneBody(),
    });
    assert.equal(genOffline.status, 400);
    assert.equal(fetchCalls.length, 0, 'unconfigured illuminator must make ZERO outbound requests');

    // 2. Key config validation + 0600 local file storage (NEVER returns key).
    const badKey = await httpRequest(port, '/api/illuminator/config', {
        method: 'POST',
        body: { apiKey: 'short key' },
    });
    assert.equal(badKey.status, 400);

    const secretKey = 'AIzaSyTestLocalKey_0123456789_SecretValue';
    const saveRes = await httpRequest(port, '/api/illuminator/config', {
        method: 'POST',
        body: { apiKey: `  ${secretKey}  ` },
    });
    assert.equal(saveRes.status, 200);
    const saveBodyText = saveRes.body.toString('utf8');
    assert.equal(saveBodyText.includes(secretKey), false, 'API key must NEVER appear in HTTP response');
    assert.deepEqual(JSON.parse(saveBodyText), {
        configured: true,
        keySource: 'local-file',
        model: ILLUMINATOR_MODEL,
        plateCount: 0,
        busy: false,
    });
    const keyFile = path.join(baseDir, 'illuminator-key.json');
    assert.equal(fs.statSync(keyFile).mode & 0o777, 0o600, 'key file must be mode 0600');

    // 3. Server-side zero-PII firewall rejects injection & unknown sprite IDs before fetch.
    const injected = await httpRequest(port, '/api/illuminator/generate', {
        method: 'POST',
        body: validSceneBody({ prompt: 'leak secret repo', repo: 'acme/private' }),
    });
    assert.equal(injected.status, 400);
    assert.equal(fetchCalls.length, 0);

    const unknownSprite = await httpRequest(port, '/api/illuminator/generate', {
        method: 'POST',
        body: validSceneBody({ cast: ['agent.claude.nonexistent'] }),
    });
    assert.equal(unknownSprite.status, 400);
    assert.equal(fetchCalls.length, 0);

    // 4. Valid generation invokes Nano Banana 3 with x-goog-api-key header + reference portraits + harbor landmark.
    const genRes = await httpRequest(port, '/api/illuminator/generate', {
        method: 'POST',
        body: validSceneBody(),
    });
    assert.equal(genRes.status, 200);
    const plate = JSON.parse(genRes.body);
    assert.ok(SAFE_PLATE_ID_RE.test(plate.id));
    assert.equal(plate.url, `/api/illuminator/plate?id=${plate.id}`);
    assert.equal(plate.dateKey, '2026-11-19');
    assert.equal(plate.style, 'woodcut');
    assert.equal(plate.styleLabel, 'Woodcut Broadsheet');
    assert.deepEqual(plate.cast, ['agent.claude.opus', 'agent.gemini.neon']);
    assert.match(plate.fable, /Release Sloop/);
    assert.equal(genRes.body.toString('utf8').includes(secretKey), false);

    assert.equal(fetchCalls.length, 1);
    assert.equal(fetchCalls[0].url, GEMINI_API_URL);
    assert.equal(fetchCalls[0].url.includes(secretKey), false, 'API key must NOT be in URL query string');
    assert.equal(fetchCalls[0].options.headers['x-goog-api-key'], secretKey);
    assert.equal(fetchCalls[0].options.redirect, 'error');
    assert.ok(fetchCalls[0].options.signal, 'expected AbortSignal.timeout');

    const sentPayload = JSON.parse(fetchCalls[0].options.body);
    assert.deepEqual(sentPayload.generationConfig, {
        responseModalities: ['IMAGE'],
        imageConfig: { aspectRatio: '16:9', imageSize: '1K' },
    });
    const parts = sentPayload.contents[0].parts;
    // 2 character portraits + 1 harbor landmark + 1 compiled prompt text = 4 parts
    assert.equal(parts.length, 4);
    assert.equal(parts[0].inlineData.mimeType, 'image/png');
    assert.equal(parts[1].inlineData.mimeType, 'image/png');
    assert.equal(parts[2].inlineData.mimeType, 'image/png');
    assert.ok(parts[3].text.includes(plate.fable));

    // 5. List plates (all & filtered by dateKey) and serve plate image bytes.
    const listAll = await httpRequest(port, '/api/illuminator/plates');
    assert.equal(listAll.status, 200);
    const allPlates = JSON.parse(listAll.body);
    assert.equal(allPlates.length, 1);
    assert.equal(allPlates[0].id, plate.id);

    const listMatch = await httpRequest(port, '/api/illuminator/plates?dateKey=2026-11-19');
    assert.equal(JSON.parse(listMatch.body).length, 1);
    const listOther = await httpRequest(port, '/api/illuminator/plates?dateKey=2026-11-20');
    assert.equal(JSON.parse(listOther.body).length, 0);
    const listBadDate = await httpRequest(port, '/api/illuminator/plates?dateKey=not-a-date');
    assert.equal(listBadDate.status, 400);

    const imageRes = await httpRequest(port, `/api/illuminator/plate?id=${plate.id}`);
    assert.equal(imageRes.status, 200);
    assert.equal(imageRes.headers['content-type'], 'image/png');
    assert.equal(imageRes.headers['cache-control'], 'private, max-age=3600');
    assert.deepEqual(imageRes.body, TINY_PNG);

    // 6. Path traversal rejection on plate read & delete.
    for (const badId of ['../../etc/passwd', '../illuminator-key.json', '2026-11-19-woodcut-ZZZZZZZZ', '']) {
        const r1 = await httpRequest(port, `/api/illuminator/plate?id=${encodeURIComponent(badId)}`);
        assert.equal(r1.status, 400, `expected 400 for plate id ${badId}`);
        const r2 = await httpRequest(port, '/api/illuminator/delete', { method: 'POST', body: { id: badId } });
        assert.equal(r2.status, 400, `expected 400 for delete id ${badId}`);
    }

    // 7. Delete plate cleans up both .png and .json.
    const delRes = await httpRequest(port, '/api/illuminator/delete', {
        method: 'POST',
        body: { id: plate.id },
    });
    assert.equal(delRes.status, 200);
    assert.deepEqual(JSON.parse(delRes.body), { ok: true, id: plate.id, deleted: true });
    const afterDel = await httpRequest(port, `/api/illuminator/plate?id=${plate.id}`);
    assert.equal(afterDel.status, 404);

    // 8. Clear local key returns to offline state.
    const clearRes = await httpRequest(port, '/api/illuminator/config', {
        method: 'POST',
        body: { clear: true },
    });
    assert.equal(clearRes.status, 200);
    assert.equal(JSON.parse(clearRes.body).configured, false);
    assert.equal(fs.existsSync(keyFile), false);
});

test('illuminator service enforces max-1 concurrency (429), magic-byte validation, byte cap, and key redaction', async (t) => {
    const baseDir = makeTempDir('claudeville-illuminator-guards-');
    t.after(() => fs.rmSync(baseDir, { recursive: true, force: true }));
    const secretKey = 'AIzaSyGuardSecretKey_9876543210';

    // 1. Concurrency lock (429)
    let releaseFirst;
    const firstGate = new Promise(resolve => { releaseFirst = resolve; });
    const slowService = createIlluminatorService({
        baseDir,
        env: { CLAUDEVILLE_GEMINI_API_KEY: secretKey },
        fetchImpl: async () => {
            await firstGate;
            return makeStreamingJsonResponse({
                candidates: [{ content: { parts: [{ inlineData: { mimeType: 'image/png', data: TINY_PNG.toString('base64') } }] } }],
            });
        },
    });
    assert.equal(slowService.getStatus().keySource, 'env');
    const firstPromise = slowService.generatePlate(validSceneBody());
    assert.equal(slowService.getStatus().busy, true);
    await assert.rejects(
        () => slowService.generatePlate(validSceneBody()),
        (err) => err instanceof IlluminatorError && err.statusCode === 429,
    );
    releaseFirst();
    const completed = await firstPromise;
    assert.ok(SAFE_PLATE_ID_RE.test(completed.id));
    assert.equal(slowService.getStatus().busy, false);

    // 2. Rejects non-PNG/JPEG payload (SVG/HTML) with 502
    const badFormatService = createIlluminatorService({
        baseDir,
        env: { CLAUDEVILLE_GEMINI_API_KEY: secretKey },
        fetchImpl: async () => makeStreamingJsonResponse({
            candidates: [{
                content: {
                    parts: [{
                        inlineData: {
                            mimeType: 'image/svg+xml',
                            data: Buffer.from('<svg><script>alert(1)</script></svg>').toString('base64'),
                        },
                    }],
                },
            }],
        }),
    });
    await assert.rejects(
        () => badFormatService.generatePlate(validSceneBody()),
        (err) => err.statusCode === 502 && /PNG or JPEG/.test(err.message),
    );

    // 3. Rejects oversized decoded image (> 12 MB) with 502
    const oversizedBuf = Buffer.alloc(MAX_IMAGE_BYTES + 16, 0);
    TINY_PNG.copy(oversizedBuf, 0, 0, 8);
    const oversizedService = createIlluminatorService({
        baseDir,
        env: { CLAUDEVILLE_GEMINI_API_KEY: secretKey },
        fetchImpl: async () => makeStreamingJsonResponse({
            candidates: [{
                content: {
                    parts: [{
                        inlineData: {
                            mimeType: 'image/png',
                            data: oversizedBuf.toString('base64'),
                        },
                    }],
                },
            }],
        }),
    });
    await assert.rejects(
        () => oversizedService.generatePlate(validSceneBody()),
        (err) => err.statusCode === 502 && /12 MB|maximum allowed size/.test(err.message),
    );

    // 4. Ambient GEMINI_API_KEY does NOT silently configure Illuminator (requires explicit CLAUDEVILLE_GEMINI_API_KEY or local key)
    const ambientService = createIlluminatorService({
        baseDir: makeTempDir('claudeville-ambient-'),
        env: { GEMINI_API_KEY: secretKey },
        fetchImpl: async () => { throw new Error('must not call network'); },
    });
    assert.equal(ambientService.getStatus().configured, false);
    assert.equal(ambientService.getStatus().keySource, 'none');

    // 5. Group/world-readable key file (0644) is rejected on POSIX hosts
    if (process.platform !== 'win32') {
        const looseDir = makeTempDir('claudeville-loose-');
        fs.writeFileSync(path.join(looseDir, 'illuminator-key.json'), JSON.stringify({ apiKey: secretKey }), { mode: 0o644 });
        fs.chmodSync(path.join(looseDir, 'illuminator-key.json'), 0o644);
        const looseService = createIlluminatorService({ baseDir: looseDir, env: {} });
        assert.equal(looseService.getStatus().configured, false);
        fs.rmSync(looseDir, { recursive: true, force: true });
    }

    // 6. Redacts secretKey if upstream error echoes it (explicit CLAUDEVILLE_GEMINI_API_KEY)
    const leakyUpstream = createIlluminatorService({
        baseDir,
        env: { CLAUDEVILLE_GEMINI_API_KEY: secretKey },
        fetchImpl: async () => makeStreamingJsonResponse(
            { error: { message: `Invalid token ${secretKey} on upstream` } },
            { status: 500 },
        ),
    });
    await assert.rejects(
        () => leakyUpstream.generatePlate(validSceneBody()),
        (err) => err.statusCode === 502 && !err.message.includes(secretKey),
    );

    // 7. Personalized Day mode persists detailMode + projects and routes prompt to model
    let capturedPrompt = '';
    const personalizedService = createIlluminatorService({
        baseDir: makeTempDir('claudeville-pers-'),
        env: { CLAUDEVILLE_GEMINI_API_KEY: secretKey },
        fetchImpl: async (_url, init) => {
            const parsed = JSON.parse(init.body);
            const textPart = parsed.contents[0].parts.find(p => typeof p.text === 'string');
            capturedPrompt = textPart?.text || '';
            return makeStreamingJsonResponse({
                candidates: [{
                    content: {
                        parts: [{ inlineData: { mimeType: 'image/png', data: TINY_PNG.toString('base64') } }],
                    },
                }],
            });
        },
    });
    const persPlate = await personalizedService.generatePlate(validSceneBody({
        detailMode: 'personalized',
        style: 'manuscript',
        projects: ['fire-sharker', 'claude-ville'],
        highlights: ['photometric relief and painted horizons'],
        milestones: ['keel-laid', 'maiden-voyage'],
        villagers: ['Rowan', 'Kestrel'],
        peakPeriod: 'afternoon',
        dayNote: 'Shipping v0.74 Living Relief',
    }));
    assert.equal(persPlate.detailMode, 'personalized');
    assert.deepEqual(persPlate.projects, ['fire-sharker', 'claude-ville']);
    assert.match(capturedPrompt, /fire-sharker/i);
    assert.match(capturedPrompt, /claude-ville/i);
    assert.match(capturedPrompt, /photometric relief and painted horizons/i);
    assert.match(capturedPrompt, /Shipping v0\.74 Living Relief/);
    const listed = personalizedService.listPlates({ dateKey: '2026-11-19' });
    assert.equal(listed.length, 1);
    assert.deepEqual(listed[0].projects, ['fire-sharker', 'claude-ville']);
});

test('server.js registers all 6 illuminator routes with strict GET/POST method guards', async (t) => {
    const home = makeTempDir('claudeville-server-illum-');
    const originalHome = process.env.HOME;
    const originalDir = process.env.CLAUDEVILLE_ILLUMINATOR_DIR;
    const originalGit = process.env.CLAUDEVILLE_DISABLE_GIT_ENRICHMENT;
    process.env.HOME = home;
    process.env.CLAUDEVILLE_ILLUMINATOR_DIR = path.join(home, 'illum');
    process.env.CLAUDEVILLE_DISABLE_GIT_ENRICHMENT = '1';

    t.mock.method(require('../../claudeville/services/usageQuota.js'), 'init', () => {});
    t.mock.method(console, 'log', () => {});
    const runtime = require('../../claudeville/server.js');
    const listen = http.Server.prototype.listen;
    const redirect = t.mock.method(http.Server.prototype, 'listen', function (port, ...args) {
        return listen.call(this, 0, ...args);
    });
    const server = runtime.startServer();
    redirect.mock.restore();
    t.after(async () => {
        const closed = server.listening ? once(server, 'close') : null;
        runtime.shutdownRuntime({ reason: 'illuminator-route-test', exitProcess: false });
        await closed;
        if (originalHome === undefined) delete process.env.HOME; else process.env.HOME = originalHome;
        if (originalDir === undefined) delete process.env.CLAUDEVILLE_ILLUMINATOR_DIR; else process.env.CLAUDEVILLE_ILLUMINATOR_DIR = originalDir;
        if (originalGit === undefined) delete process.env.CLAUDEVILLE_DISABLE_GIT_ENRICHMENT; else process.env.CLAUDEVILLE_DISABLE_GIT_ENRICHMENT = originalGit;
        fs.rmSync(home, { recursive: true, force: true });
    });
    await once(server, 'listening');
    const port = server.address().port;

    const status = await httpRequest(port, '/api/illuminator/status');
    assert.equal(status.status, 200);
    assert.equal(JSON.parse(status.body).model, ILLUMINATOR_MODEL);

    const plates = await httpRequest(port, '/api/illuminator/plates');
    assert.equal(plates.status, 200);
    assert.deepEqual(JSON.parse(plates.body), []);

    // Wrong methods return 405
    assert.equal((await httpRequest(port, '/api/illuminator/status', { method: 'POST', body: {} })).status, 405);
    assert.equal((await httpRequest(port, '/api/illuminator/plates', { method: 'POST', body: {} })).status, 405);
    assert.equal((await httpRequest(port, '/api/illuminator/plate?id=2026-11-19-woodcut-deadbeef', { method: 'POST', body: {} })).status, 405);
    assert.equal((await httpRequest(port, '/api/illuminator/config', { method: 'GET' })).status, 405);
    assert.equal((await httpRequest(port, '/api/illuminator/generate', { method: 'GET' })).status, 405);
    assert.equal((await httpRequest(port, '/api/illuminator/delete', { method: 'GET' })).status, 405);
});

test('local key checks ownership on the opened file and refuses links', { skip: process.platform === 'win32' }, t => {
    const baseDir = makeTempDir('claudeville-key-owner-');
    t.after(() => fs.rmSync(baseDir, { recursive: true, force: true }));
    const file = path.join(baseDir, 'illuminator-key.json');
    const target = path.join(baseDir, 'target');
    fs.writeFileSync(target, JSON.stringify({ apiKey: 'test-local-key' }), { mode: 0o600 });
    fs.symlinkSync(target, file);
    const service = createIlluminatorService({ baseDir, env: {} });
    assert.equal(service.getStatus().configured, false);
    fs.unlinkSync(file);
    fs.renameSync(target, file);
    const fstat = fs.fstatSync;
    const check = t.mock.method(fs, 'fstatSync', fd => Object.assign(fstat(fd), { uid: process.getuid() + 1 }));
    assert.equal(service.getStatus().configured, false);
    assert.equal(check.mock.callCount(), 1);
    assert.throws(() => fstat(check.mock.calls[0].arguments[0]), { code: 'EBADF' });
});
