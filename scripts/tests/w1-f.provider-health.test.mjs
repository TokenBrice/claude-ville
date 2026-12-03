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

    await t.test('provider enumeration isolates an inaccessible Gemini root', (t) => {
      const geminiRoot = path.join(tmpHome, '.gemini');
      const statSync = fs.statSync;
      t.mock.method(fs, 'statSync', (file, ...args) => {
        if (file === geminiRoot) throw Object.assign(new Error('fixture denial'), { code: 'EACCES' });
        return statSync(file, ...args);
      });
      const providers = registry.getActiveProviders().map(record => record.provider);
      assert.ok(providers.includes('omp'));
      assert.ok(!providers.includes('gemini'));
      assert.equal(healthFor(registry, 'gemini').health, 'degraded');
      assert.equal(healthFor(registry, 'gemini').errorCode, 'EACCES');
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
      assert.equal(healthFor(registry, 'gemini').health, 'healthy');

      writeSession(torn, 'repaired');
      assert.equal(scan().get('gemini-torn').lastMessage, 'repaired');
      assert.equal(healthFor(registry, 'gemini').health, 'healthy');

      for (const body of ['', '{"messages":']) {
        now += 1_000;
        fs.writeFileSync(torn, body);
        fs.utimesSync(torn, now / 1000, now / 1000);
        rows = scan();
        assert.equal(rows.get('gemini-torn').lastMessage, 'repaired');
        assert.equal(rows.get('gemini-torn').freshness.state, 'stale');
        assert.equal(healthFor(registry, 'gemini').health, 'healthy');
        assert.equal(healthFor(registry, 'gemini').errorCode, null);
      }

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
      assert.equal(healthFor(registry, 'grok').health, 'healthy');

      writeSummary('torn', JSON.stringify({ info: { id: 'torn' } }));
      const recovered = scan();
      assert.equal(recovered.get('grok-torn').freshness.state, 'fresh');
      assert.equal(recovered.get('grok-healthy').freshness.state, 'fresh');
      assert.equal(healthFor(registry, 'grok').health, 'healthy');
    });

    await t.test('Antigravity scans its local surface when optional T3 discovery is denied', (t) => {
      const nativeId = '1a111111-1111-4111-8111-111111111111';
      const adapter = registry.adapters.find(adapter => adapter.provider === 'antigravity');
      const transcript = path.join(adapter.homeDir, 'brain', nativeId, '.system_generated', 'logs', 'transcript.jsonl');
      fs.mkdirSync(path.dirname(transcript), { recursive: true });
      fs.writeFileSync(transcript, JSON.stringify({
        type: 'USER_INPUT', content: 'Local session', created_at: new Date().toISOString(), step_index: 1,
      }) + '\n');
      const t3 = path.join(tmpHome, '.t3', 'userdata', 'providers', 'antigravity');
      const readdirSync = fs.readdirSync;
      t.mock.method(fs, 'readdirSync', (dir, ...args) => {
        if (dir === t3) throw Object.assign(new Error('fixture denial'), { code: 'EACCES' });
        return readdirSync(dir, ...args);
      });
      assert.ok(registry.getActiveProviders().some(record => record.provider === 'antigravity'));
      const session = registry.getAllSessions(ACTIVE_THRESHOLD_MS, { force: true })
        .find(row => row.sessionId === `antigravity-${nativeId}`);
      assert.equal(session?.freshness.state, 'fresh');
      assert.equal(healthFor(registry, 'antigravity').errorCode, 'EACCES');

      const logsDir = path.dirname(transcript);
      const statSync = fs.statSync;
      let denyLogs = true;
      t.mock.method(fs, 'statSync', (file, ...args) => {
        if (denyLogs && typeof file === 'string' && file.startsWith(logsDir)) {
          throw Object.assign(new Error('fixture logs denial'), { code: 'EACCES' });
        }
        return statSync(file, ...args);
      });
      const stale = registry.getAllSessions(ACTIVE_THRESHOLD_MS, { force: true })
        .find(row => row.sessionId === `antigravity-${nativeId}`);
      assert.equal(stale?.freshness.state, 'stale');
      assert.equal(healthFor(registry, 'antigravity').errorCode, 'EACCES');
      denyLogs = false;
      const recovered = registry.getAllSessions(ACTIVE_THRESHOLD_MS, { force: true })
        .find(row => row.sessionId === `antigravity-${nativeId}`);
      assert.equal(recovered?.freshness.state, 'fresh');
    });

    await t.test('Codex retries a denied day listing and a failed new rollout stat without another directory change', (t) => {
      const root = path.join(tmpHome, '.codex', 'sessions');
      const day = path.join(root, '2026', '12', '03');
      fs.mkdirSync(day, { recursive: true });
      let now = Date.now();
      t.mock.method(Date, 'now', () => now);
      const writeRollout = id => {
        const file = path.join(day, `rollout-${id}.jsonl`);
        fs.writeFileSync(file, JSON.stringify({ type: 'session_meta', payload: { id, cwd: '/fixture' } }) + '\n');
        fs.utimesSync(day, now / 1000, now / 1000);
        return file;
      };
      const scan = () => {
        now += 2_001;
        return new Map(registry.getAllSessions(ACTIVE_THRESHOLD_MS)
          .filter(row => row.provider === 'codex').map(row => [row.sessionId, row]));
      };
      writeRollout('old');
      assert.ok(scan().has('codex-old'));
      const latest = writeRollout('new');
      const readdirSync = fs.readdirSync;
      const statSync = fs.statSync;
      const deny = () => Object.assign(new Error('fixture denial'), { code: 'EACCES' });
      let denied = day;
      t.mock.method(fs, 'readdirSync', (dir, ...args) => {
        if (dir === denied) throw deny();
        return readdirSync(dir, ...args);
      });
      t.mock.method(fs, 'statSync', (file, ...args) => {
        if (file === denied && file !== day) throw deny();
        return statSync(file, ...args);
      });
      assert.equal(scan().get('codex-old')?.freshness.state, 'stale');
      denied = latest;
      assert.equal(scan().has('codex-new'), false);
      assert.equal(healthFor(registry, 'codex').errorCode, 'EACCES');
      denied = root;
      assert.equal(scan().get('codex-old')?.freshness.state, 'stale');
      denied = null;
      assert.equal(scan().get('codex-new')?.freshness.state, 'fresh');
    });

    await t.test('Claude retains a quiet session while its winning PID record is torn', {
      skip: process.platform !== 'linux',
    }, (t) => {
      const root = path.join(tmpHome, '.claude');
      const project = '/fixture/quiet';
      const id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
      const projectDir = path.join(root, 'projects', project.replace(/[^a-zA-Z0-9]/g, '-'));
      const file = path.join(projectDir, `${id}.jsonl`);
      const pidFile = path.join(root, 'sessions', `${process.pid}.json`);
      const now = Date.now();
      const old = now - ACTIVE_THRESHOLD_MS - 30_000;
      const proc = fs.readFileSync('/proc/self/stat', 'utf8');
      const record = JSON.stringify({
        sessionId: id, pid: process.pid, procStart: proc.slice(proc.lastIndexOf(')') + 2).split(' ')[19],
        status: 'busy', statusUpdatedAt: now, name: 'Quiet session', nameSource: 'user',
      });
      fs.mkdirSync(projectDir, { recursive: true });
      fs.mkdirSync(path.dirname(pidFile), { recursive: true });
      t.after(() => fs.unlinkSync(pidFile));
      fs.writeFileSync(file, JSON.stringify({ type: 'user', cwd: project, timestamp: new Date(old).toISOString(), message: { role: 'user', content: 'Work' } }) + '\n');
      fs.utimesSync(file, old / 1000, old / 1000);
      fs.writeFileSync(pidFile, record);
      const scan = () => registry.getAllSessions(ACTIVE_THRESHOLD_MS, { force: true })
        .find(row => row.sessionId === id);
      assert.equal(scan()?.signalSource, 'registry');
      fs.writeFileSync(pidFile, '');
      assert.equal(scan()?.freshness.state, 'stale');
      assert.equal(healthFor(registry, 'claude').health, 'healthy');
      fs.writeFileSync(pidFile, record);
      assert.equal(scan()?.freshness.state, 'fresh');

      // When the transcript is also active, EACCES on the PID file must still retain
      // the last known PID-derived state as stale instead of degrading to a fresh fallback.
      fs.utimesSync(file, now / 1000, now / 1000);
      assert.equal(scan()?.signalSource, 'registry');
      fs.utimesSync(pidFile, (now + 5_000) / 1000, (now + 5_000) / 1000);
      const openSync = fs.openSync;
      let denyPid = true;
      t.mock.method(fs, 'openSync', (target, ...args) => {
        if (denyPid && target === pidFile) throw Object.assign(new Error('fixture pid denial'), { code: 'EACCES' });
        return openSync(target, ...args);
      });
      const deniedRow = scan();
      assert.equal(deniedRow?.freshness.state, 'stale');
      assert.equal(deniedRow?.signalSource, 'registry');
      assert.equal(deniedRow?.agentName, 'Quiet session');
      assert.equal(healthFor(registry, 'claude').errorCode, 'EACCES');
      denyPid = false;
      assert.equal(scan()?.freshness.state, 'fresh');
    });

    await t.test('Kimi retries incomplete discovery and torn state on ordinary polls', (t) => {
      const codeWorkspace = path.join(tmpHome, '.kimi-code', 'sessions', 'workspace');
      const legacyProject = path.join(tmpHome, '.kimi', 'sessions', 'project');
      const fixtures = [
        { dir: codeWorkspace, id: 'code', wire: 'agents/main/wire.jsonl', state: { isCustomTitle: true, title: 'Code' } },
        { dir: legacyProject, id: 'legacy', wire: 'wire.jsonl', state: { custom_title: 'Legacy' } },
      ];
      for (const { dir, id, wire, state } of fixtures) {
        const wirePath = path.join(dir, id, wire);
        fs.mkdirSync(path.dirname(wirePath), { recursive: true });
        fs.writeFileSync(wirePath, '{}\n');
        fs.writeFileSync(path.join(dir, id, 'state.json'), JSON.stringify(state));
      }
      let now = Date.now();
      t.mock.method(Date, 'now', () => now);
      const scan = () => {
        now += 2_001;
        return new Map(registry.getAllSessions(ACTIVE_THRESHOLD_MS)
          .filter(row => row.provider === 'kimi').map(row => [row.sessionId, row]));
      };
      const initial = scan();
      assert.equal(initial.get('kimi-code').agentName, 'Code');
      assert.equal(initial.get('kimi-legacy').agentName, 'Legacy');
      now += 5_000;

      const readdirSync = fs.readdirSync;
      let deny = true;
      t.mock.method(fs, 'readdirSync', (dir, ...args) => {
        if (deny && (dir === codeWorkspace || dir === legacyProject)) {
          throw Object.assign(new Error('fixture denial'), { code: 'EACCES' });
        }
        return readdirSync(dir, ...args);
      });
      for (let i = 0; i < 2; i++) {
        const rows = scan();
        assert.equal(rows.get('kimi-code')?.freshness.state, 'stale');
        assert.equal(rows.get('kimi-legacy')?.freshness.state, 'stale');
        assert.equal(healthFor(registry, 'kimi').errorCode, 'EACCES');
      }
      deny = false;
      assert.ok([...scan().values()].every(row => row.freshness.state === 'fresh'));

      for (const { dir, id } of fixtures) fs.writeFileSync(path.join(dir, id, 'state.json'), '{"title":');
      for (let i = 0; i < 2; i++) {
        const rows = scan();
        assert.equal(rows.get('kimi-code')?.freshness.state, 'stale');
        assert.equal(rows.get('kimi-legacy')?.freshness.state, 'stale');
        assert.equal(healthFor(registry, 'kimi').health, 'healthy');
      }
      for (const { dir, id, state } of fixtures) fs.writeFileSync(path.join(dir, id, 'state.json'), JSON.stringify(state));
      const recovered = scan();
      assert.equal(recovered.get('kimi-code')?.freshness.state, 'fresh');
      assert.equal(recovered.get('kimi-legacy')?.freshness.state, 'fresh');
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
