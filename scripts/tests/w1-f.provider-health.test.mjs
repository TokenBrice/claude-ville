import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { makeTempDir } from './support/tmp.mjs';
import './support/adapter-fixture-env.cjs';

const require = createRequire(import.meta.url);
const REPO_ROOT = fileURLToPath(new URL('../..', import.meta.url));
const ACTIVE_THRESHOLD_MS = 10 * 60 * 1000;

function writeTranscript(filePath, { malformedMiddle = false, trailingPartial = false } = {}) {
  const now = new Date().toISOString();
  const sessionId = '01900000-0000-7000-8000-000000000099';
  const records = [
    JSON.stringify({ type: 'title', title: 'Provider health fixture', updatedAt: now }),
    ...(malformedMiddle ? ['{"type":"broken"'] : []),
    JSON.stringify({ type: 'session', id: sessionId, timestamp: now, cwd: '/fixture/project' }),
    JSON.stringify({
      type: 'message',
      id: 'assistant-health',
      timestamp: now,
      message: { role: 'assistant', content: [{ type: 'text', text: 'Fixture ready.' }] },
    }),
  ];
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${records.join('\n')}\n${trailingPartial ? '{"type":"message"' : ''}`);
}

function healthFor(registry, provider) {
  return registry.getProviderHealth().find((record) => record.id === provider);
}

test('provider health records distinguish absence, emptiness, parser damage, and failures', async (t) => {
  const tmpHome = makeTempDir('claudeville-provider-health-');
  const previousHome = process.env.HOME;
  const previousGitSetting = process.env.CLAUDEVILLE_DISABLE_GIT_ENRICHMENT;
  process.env.HOME = tmpHome;
  process.env.CLAUDEVILLE_DISABLE_GIT_ENRICHMENT = '1';

  const registry = require(path.join(REPO_ROOT, 'claudeville/adapters/index.js'));
  const omp = registry.adapters.find((adapter) => adapter.provider === 'omp');
  const claude = registry.adapters.find((adapter) => adapter.provider === 'claude');
  const sessionsDir = path.join(tmpHome, '.omp', 'agent', 'sessions');
  const transcriptPath = path.join(sessionsDir, 'fixture-project', 'health.jsonl');

  try {
    await t.test('a missing provider directory is unavailable', () => {
      registry.getAllSessions(ACTIVE_THRESHOLD_MS, { force: true });
      assert.deepEqual(healthFor(registry, 'omp').health, 'unavailable');
      assert.equal(healthFor(registry, 'omp').sessions, 0);
    });

    await t.test('an installed empty provider is empty, not degraded', () => {
      fs.mkdirSync(sessionsDir, { recursive: true });
      registry.getAllSessions(ACTIVE_THRESHOLD_MS, { force: true });
      assert.equal(healthFor(registry, 'omp').health, 'empty');
      assert.equal(healthFor(registry, 'omp').sessions, 0);
    });

    await t.test('a valid transcript is healthy and reports its session count', () => {
      writeTranscript(transcriptPath);
      const sessions = registry.getAllSessions(ACTIVE_THRESHOLD_MS, { force: true });
      assert.equal(sessions.filter((session) => session.provider === 'omp').length, 1);
      assert.equal(healthFor(registry, 'omp').health, 'healthy');
      assert.equal(healthFor(registry, 'omp').sessions, 1);
      assert.ok(healthFor(registry, 'omp').lastSuccessAt > 0);
    });

    await t.test('a malformed middle JSONL line reports skipped lines without claiming a read failure', () => {
      writeTranscript(transcriptPath, { malformedMiddle: true });
      registry.invalidateSessionCaches({ provider: 'omp' });
      registry.getAllSessions(ACTIVE_THRESHOLD_MS, { force: true });
      assert.equal(healthFor(registry, 'omp').health, 'healthy');
      assert.ok(healthFor(registry, 'omp').skippedLines > 0);
      assert.equal(healthFor(registry, 'omp').errorCode, null);
    });

    await t.test('a trailing partial JSONL line remains healthy', () => {
      writeTranscript(transcriptPath, { trailingPartial: true });
      registry.invalidateSessionCaches({ provider: 'omp' });
      registry.getAllSessions(ACTIVE_THRESHOLD_MS, { force: true });
      assert.equal(healthFor(registry, 'omp').health, 'healthy');
      assert.equal(healthFor(registry, 'omp').sessions, 1);
      assert.equal(healthFor(registry, 'omp').errorCode, null);
    });

    await t.test('one failed adapter does not erase healthy sessions from the aggregate', () => {
      const originalIsAvailable = claude.isAvailable;
      const originalGetActiveSessions = claude.getActiveSessions;
      claude.isAvailable = () => true;
      claude.getActiveSessions = () => {
        const error = new Error('fixture read failure');
        error.code = 'EACCES';
        throw error;
      };
      try {
        const sessions = registry.getAllSessions(ACTIVE_THRESHOLD_MS, { force: true });
        assert.equal(sessions.filter((session) => session.provider === 'omp').length, 1);
        assert.equal(healthFor(registry, 'omp').health, 'healthy');
        assert.equal(healthFor(registry, 'claude').health, 'degraded');
        assert.equal(healthFor(registry, 'claude').errorCode, 'EACCES');
      } finally {
        claude.isAvailable = originalIsAvailable;
        claude.getActiveSessions = originalGetActiveSessions;
      }
    });

    await t.test('Gemini isolates unreadable and torn files and bounds each stale row from its own scan', (t) => {
      const root = path.join(tmpHome, '.gemini', 'tmp');
      const chats = path.join(root, 'project', 'chats');
      const slow = path.join(chats, 'session-slow.json');
      const fast = path.join(chats, 'session-fast.json');
      const torn = path.join(chats, 'session-torn.json');
      fs.mkdirSync(chats, { recursive: true });
      let now = Date.now();
      t.mock.method(Date, 'now', () => now);
      const writeSession = (file, text) => {
        fs.writeFileSync(file, JSON.stringify({ messages: [{ type: 'gemini', content: text }] }));
        fs.utimesSync(file, now / 1000, now / 1000);
      };
      const scan = () => new Map(registry.getAllSessions(ACTIVE_THRESHOLD_MS, { force: true })
        .filter(session => session.provider === 'gemini').map(session => [session.sessionId, session]));
      const deny = () => Object.assign(new Error(`fixture denial at ${root}`), { code: 'EACCES' });
      const readFileSync = fs.readFileSync;
      let blockSlow = false;
      t.mock.method(fs, 'readFileSync', (file, ...args) => {
        if (blockSlow && file === slow) throw deny();
        return readFileSync(file, ...args);
      });
      writeSession(slow, 'original');
      writeSession(fast, 'healthy');
      const initialAt = scan().get('gemini-slow').freshness.observedAt;
      now += 5_000;
      scan();
      const lastSlowScan = now;

      now += 1_000;
      writeSession(slow, 'unreadable content');
      writeSession(fast, 'healthy again');
      blockSlow = true;
      let rows = scan();
      assert.equal(rows.get('gemini-fast').lastMessage, 'healthy again');
      assert.deepEqual(rows.get('gemini-slow').freshness, { state: 'stale', observedAt: lastSlowScan, ageMs: 1_000 });
      assert.ok(lastSlowScan > initialAt, 'an unchanged successful read still advances the retention clock');
      assert.equal(healthFor(registry, 'gemini').health, 'degraded');
      assert.equal(healthFor(registry, 'gemini').errorCode, 'EACCES');
      assert.ok(!JSON.stringify(healthFor(registry, 'gemini')).includes(root));

      now = lastSlowScan + 59_999;
      writeSession(fast, 'healthy near expiry');
      assert.equal(scan().get('gemini-slow').freshness.state, 'stale');
      now++;
      writeSession(fast, 'healthy after expiry');
      rows = scan();
      assert.equal(rows.has('gemini-slow'), false);
      assert.equal(rows.get('gemini-fast').lastMessage, 'healthy after expiry');
      assert.equal(rows.get('gemini-fast').freshness.state, 'fresh');

      blockSlow = false;
      fs.writeFileSync(torn, '{"messages":[');
      fs.utimesSync(torn, now / 1000, now / 1000);
      rows = scan();
      assert.equal(rows.get('gemini-slow').lastMessage, 'unreadable content');
      assert.equal(rows.get('gemini-slow').freshness.state, 'fresh');
      assert.equal(rows.has('gemini-torn'), false, 'a torn file cannot create an active placeholder');
      assert.equal(rows.get('gemini-fast').freshness.state, 'fresh');
      assert.equal(healthFor(registry, 'gemini').health, 'degraded');

      writeSession(torn, 'repaired');
      assert.equal(scan().get('gemini-torn').lastMessage, 'repaired');
      assert.equal(healthFor(registry, 'gemini').health, 'healthy');

      now += 1_000;
      const readdirSync = fs.readdirSync;
      t.mock.method(fs, 'readdirSync', (dir, ...args) => {
        if (dir === root) throw deny();
        return readdirSync(dir, ...args);
      });
      rows = scan();
      assert.equal(rows.size, 3);
      assert.ok([...rows.values()].every(row => row.freshness.state === 'stale'));
      assert.equal(healthFor(registry, 'gemini').health, 'degraded');
      assert.equal(healthFor(registry, 'gemini').errorCode, 'EACCES');
    });

    await t.test('a torn Grok summary leaves its healthy sibling fresh and is retried', () => {
      const root = path.join(tmpHome, '.grok', 'sessions', 'project');
      const writeSummary = (id, body) => {
        const dir = path.join(root, id);
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, 'summary.json'), body);
      };
      const scan = () => new Map(registry.getAllSessions(ACTIVE_THRESHOLD_MS, { force: true })
        .filter(session => session.provider === 'grok').map(session => [session.sessionId, session]));

      writeSummary('torn', '{"info":');
      writeSummary('healthy', JSON.stringify({ info: { id: 'healthy' } }));
      assert.deepEqual([...scan().keys()], ['grok-healthy']);
      assert.equal(healthFor(registry, 'grok').health, 'degraded');

      writeSummary('torn', JSON.stringify({ info: { id: 'torn' } }));
      const recovered = scan();
      assert.equal(recovered.get('grok-torn').freshness.state, 'fresh');
      assert.equal(recovered.get('grok-healthy').freshness.state, 'fresh');
      assert.equal(healthFor(registry, 'grok').health, 'healthy');
    });

    await t.test('a watch-path error degrades only the failing provider', () => {
      const originalGetWatchPaths = omp.getWatchPaths;
      omp.getWatchPaths = () => {
        throw new Error('fixture watch failure');
      };
      try {
        registry.getAllWatchPaths({ sessions: [], activeThresholdMs: ACTIVE_THRESHOLD_MS });
        assert.equal(healthFor(registry, 'omp').health, 'degraded');
        assert.equal(healthFor(registry, 'omp').watchState, 'failed');
        assert.equal(healthFor(registry, 'omp').errorCode, 'ADAPTER_WATCH_FAILED');
      } finally {
        omp.getWatchPaths = originalGetWatchPaths;
      }
    });

    await t.test('the isolated route serializer exposes bounded health data without path strings', () => {
      // The HTTP listener is intentionally not started here. The route delegates to
      // this serializer, so the public contract and path-leak guard stay pure.
      const { _providerHealthTest } = require(path.join(REPO_ROOT, 'claudeville/server.js'));
      const payload = _providerHealthTest.buildProvidersPayload();
      assert.ok(Array.isArray(payload.providers));
      assert.equal(payload.count, payload.providers.length);
      assert.ok(Array.isArray(payload.health));
      assert.deepEqual(Object.keys(payload.health[0]), [
        'id',
        'name',
        'health',
        'sessions',
        'lastScanStartedAt',
        'lastSuccessAt',
        'errorCode',
        'watchState',
        'skippedLines',
      ]);
      for (const summary of payload.health) {
        for (const [key, value] of Object.entries(summary)) {
          if (key === 'id' || key === 'name' || typeof value !== 'string') continue;
          assert.equal(value.includes('/'), false, `${summary.id}.${key} must not contain a path`);
        }
      }

      const [sanitized] = _providerHealthTest.serializeProviderHealth([{
        id: 'allowed/id',
        name: 'Allowed/Name',
        health: 'degraded',
        errorCode: '/private/tmp/provider failure',
        watchState: '/private/tmp/watch',
      }]);
      assert.equal(sanitized.errorCode.includes('/'), false);
      assert.equal(sanitized.watchState, 'unavailable');
    });
  } finally {
    for (const adapter of registry.adapters) adapter.shutdown?.();
    fs.rmSync(tmpHome, { recursive: true, force: true });
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    if (previousGitSetting === undefined) delete process.env.CLAUDEVILLE_DISABLE_GIT_ENRICHMENT;
    else process.env.CLAUDEVILLE_DISABLE_GIT_ENRICHMENT = previousGitSetting;
  }
});
