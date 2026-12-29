import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { DatabaseSync, StatementSync } from 'node:sqlite';
import test from 'node:test';
import { makeTempDir } from './support/tmp.mjs';
import './support/adapter-fixture-env.cjs';

const require = createRequire(import.meta.url);
const t3 = require('../../claudeville/adapters/t3code');
const { createSqliteReader } = require('../../claudeville/adapters/lib/t3StateDb');
const { decorateSessionPresentation } = require('../../claudeville/adapters/sessionPresentation');

function fixture(t) {
  const home = makeTempDir('cv-t3-changes-');
  const previous = process.env.HOBOTNICA_HOME;
  const previousHome = process.env.HOME;
  process.env.HOME = home;
  process.env.HOBOTNICA_HOME = home;
  const file = t3.hobotnicaStateDbPath();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  t.after(() => {
    t3.clearT3Cache();
    db.close();
    if (previousHome == null) delete process.env.HOME;
    else process.env.HOME = previousHome;
    if (previous == null) delete process.env.HOBOTNICA_HOME;
    else process.env.HOBOTNICA_HOME = previous;
    fs.rmSync(home, { recursive: true, force: true });
  });
  db.exec(`
    CREATE TABLE orchestration_v2_projection_threads (
      thread_id TEXT PRIMARY KEY, title TEXT, provider_instance_id TEXT, updated_at INTEGER, payload_json TEXT);
    INSERT INTO orchestration_v2_projection_threads VALUES
      ('a','A','glm-acp',10,'{"titleRenamed":true,"activeProviderThreadId":"pt"}'),
      ('b','B','glm-acp',90,'{}');
    CREATE TABLE orchestration_v2_projection_messages (thread_id TEXT, role TEXT, updated_at INTEGER, payload_json TEXT);
    INSERT INTO orchestration_v2_projection_messages VALUES ('a','user',10,'{"text":"Hello"}');
  `);
  return { db, file };
}
const list = () => t3.readT3AcpGlmSessions(null, { source: 'hobotnica' });

test('T3 applies sparse sequences, preserves indexes across unrelated WAL writes, and respects the projection cursor', t => {
  const { db, file } = fixture(t);
  db.exec(`
    PRAGMA journal_mode=WAL;
    CREATE TABLE orchestration_events (sequence INTEGER PRIMARY KEY, stream_id TEXT, aggregate_kind TEXT);
    INSERT INTO orchestration_events VALUES (1,'a','thread');
    CREATE TABLE orchestration_v2_projection_metadata (projection_name TEXT, last_sequence INTEGER);
    INSERT INTO orchestration_v2_projection_metadata VALUES ('thread-projections',1);
    CREATE TABLE orchestration_v2_projection_run_attempts (thread_id TEXT, provider TEXT, payload_json TEXT);
    INSERT INTO orchestration_v2_projection_run_attempts VALUES ('a','glm-acp','{"nativeThreadId":"native"}');
  `);
  const reader = createSqliteReader(file);
  try {
    assert.equal(reader.sync().prepare('PRAGMA busy_timeout').get().timeout, 250);
  } finally { reader.close(); }
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const { all } = StatementSync.prototype;
  let rows = 0;
  t.mock.method(StatementSync.prototype, 'all', function (...args) {
    const result = all.apply(this, args);
    if (this.sourceSQL.includes('SELECT gt.threadId,')) rows += result.length;
    return result;
  });
  const title = () => t3.readT3RenamedTitles('glm-acp', ['native'], { source: 'hobotnica' }).get('native');
  assert.equal(title(), 'A');
  assert.equal(list().length, 2);
  assert.equal(rows, 2);
  const connection = () => t3._test.cachedStateQuery(file, 'probe', db => db.connection, null);
  const handle = connection();
  handle.exec("INSERT INTO temp.cv_native VALUES ('sentinel','keep')");
  db.exec("INSERT INTO orchestration_events VALUES (3000,'a','thread')");
  now += 2100;
  assert.equal(list().length, 2);
  assert.equal(rows, 2);
  db.exec(`
    UPDATE orchestration_v2_projection_threads SET title='Renamed' WHERE thread_id='a';
    UPDATE orchestration_v2_projection_metadata SET last_sequence=3000;
  `);
  now += 2100;
  assert.equal(list().find(row => row.agentId === 'native').agentName, 'Renamed');
  assert.equal(title(), 'Renamed');
  assert.equal(rows, 3);
  assert.equal(handle.prepare("SELECT native FROM temp.cv_native WHERE thread_id='sentinel'").get().native, 'keep');
});

test('projection mirrors observe edits below the high clock during concurrent updates', t => {
  const { db } = fixture(t);
  assert.equal(list().length, 2);
  db.exec("UPDATE orchestration_v2_projection_threads SET title=title||'2', updated_at=updated_at+1");
  assert.deepEqual(list().map(row => row.agentName).sort(), ['A2', 'B2']);
});

test('T3 without a projection cursor observes delayed edits, deletions and unrelated journal advances', t => {
  const { db } = fixture(t);
  db.exec(`
    CREATE TABLE orchestration_v2_projection_metadata (projection_name TEXT, last_sequence INTEGER);
    CREATE TABLE orchestration_events (sequence INTEGER PRIMARY KEY, stream_id TEXT, aggregate_kind TEXT);
    INSERT INTO orchestration_events VALUES (1,'a','thread');
  `);
  const first = () => list().find(row => row.agentId === 'a');
  assert.equal(first().lastPrompt, 'Hello');
  db.exec("UPDATE orchestration_v2_projection_messages SET updated_at=11, payload_json='{\"text\":\"Edited\"}'");
  assert.equal(first().lastPrompt, 'Edited');
  db.exec('DELETE FROM orchestration_v2_projection_messages');
  assert.ok(!first().lastPrompt);
  db.exec(`
    UPDATE orchestration_v2_projection_threads SET title='Changed', updated_at=12 WHERE thread_id='a';
    INSERT INTO orchestration_events VALUES (2,'b','thread');
  `);
  assert.equal(first().agentName, 'Changed');
  db.exec(`
    DELETE FROM orchestration_v2_projection_threads WHERE thread_id='a';
    INSERT INTO orchestration_events VALUES (3,'b','thread');
  `);
  assert.deepEqual(list().map(row => row.agentId), ['b']);
  db.exec(`
    UPDATE orchestration_v2_projection_threads SET title='Applied' WHERE thread_id='b';
    INSERT INTO orchestration_v2_projection_metadata VALUES ('thread-projections',3);
  `);
  assert.equal(list()[0].agentName, 'Applied');
});

test('T3 refreshes GLM workspace roots when a project event reaches the applied cursor', t => {
  const { db } = fixture(t);
  db.exec(`
    ALTER TABLE orchestration_v2_projection_threads ADD COLUMN project_id TEXT DEFAULT 'p';
    CREATE TABLE projection_projects (project_id TEXT PRIMARY KEY, workspace_root TEXT);
    INSERT INTO projection_projects VALUES ('p','/srv/old');
    CREATE TABLE orchestration_events (sequence INTEGER PRIMARY KEY, stream_id TEXT, aggregate_kind TEXT);
    INSERT INTO orchestration_events VALUES (1,'a','thread');
    CREATE TABLE orchestration_v2_projection_metadata (projection_name TEXT, last_sequence INTEGER);
    INSERT INTO orchestration_v2_projection_metadata VALUES ('thread-projections',1);
  `);
  assert.deepEqual(list().map(row => row.project), ['/srv/old', '/srv/old']);
  db.exec(`
    INSERT INTO orchestration_events VALUES (2,'p','project'), (3,'a','thread');
    UPDATE projection_projects SET workspace_root='/srv/new';
    UPDATE orchestration_v2_projection_metadata SET last_sequence=3;
  `);
  assert.deepEqual(list().map(row => row.project), ['/srv/new', '/srv/new']);
  assert.equal(t3.readT3AcpGlmSessionDetail('a').project, '/srv/new');
});

test('Hobotnica delegates use payload provider references and context alone has no price', t => {
  const { db } = fixture(t);
  db.exec(`
    CREATE TABLE orchestration_v2_projection_provider_threads (provider_thread_id TEXT, thread_id TEXT, status TEXT, payload_json TEXT);
    INSERT INTO orchestration_v2_projection_provider_threads VALUES
      ('pt','a','active','{"nativeThreadRef":{"nativeId":"child"},"contextUsage":{"usedTokens":99}}');
    UPDATE orchestration_v2_projection_threads SET payload_json=json_set(payload_json,'$.lineage.parentThreadId','b') WHERE thread_id='a';
    CREATE TABLE orchestration_v2_projection_run_attempts (thread_id TEXT, provider TEXT, payload_json TEXT);
    INSERT INTO orchestration_v2_projection_run_attempts VALUES ('b','antigravity','{"nativeThreadId":"lead"}');
    CREATE TABLE orchestration_v2_projection_runs (run_id TEXT, thread_id TEXT, ordinal INTEGER, provider TEXT, status TEXT, payload_json TEXT);
    INSERT INTO orchestration_v2_projection_runs VALUES ('run','a',1,'glm-acp','running','{}');
  `);
  const checkProvider = native => {
    const group = t3.readT3ActiveDelegates({ source: 'hobotnica' }).get('antigravity-lead');
    assert.equal(group.children[0].childSessionId, `zai-${native}`);
    assert.deepEqual([...t3.readT3ActiveRunNativeIds('glm-acp', { source: 'hobotnica' })], [native]);
  };
  checkProvider('child');
  db.exec('ALTER TABLE orchestration_v2_projection_runs ADD COLUMN provider_thread_id TEXT');
  checkProvider('child');
  db.exec(`
    INSERT INTO orchestration_v2_projection_provider_threads VALUES
      ('override','a','active','{"nativeThreadRef":{"nativeId":"override"}}');
    UPDATE orchestration_v2_projection_runs SET provider_thread_id='override';
  `);
  checkProvider('override');
  const child = decorateSessionPresentation(list().find(row => row.agentId === 'child'));
  assert.equal(child.tokenUsage.contextWindow, 99);
  assert.equal(child.cost.usd, null);
  assert.equal(child.cost.availability, 'unavailable');
});

test('a transient GLM detail read failure retains the previous detail and retries', t => {
  fixture(t);
  const { getSessionDetailByProvider } = require('../../claudeville/adapters/index');
  const detail = () => getSessionDetailByProvider('zai', 'zai-a', undefined, { force: true });
  assert.equal(detail().messages[0].text, 'Hello');
  t3.clearT3Cache();
  const { all } = StatementSync.prototype;
  const mock = t.mock.method(StatementSync.prototype, 'all', function (...args) {
    if (this.sourceSQL.includes('SELECT gt.threadId,')) throw Object.assign(new Error('busy'), { code: 'SQLITE_BUSY' });
    return all.apply(this, args);
  });
  t.mock.method(console, 'error', () => {});
  const previous = detail();
  assert.equal(previous.freshness.state, 'stale');
  assert.equal(previous.messages[0].text, 'Hello');
  mock.mock.restore();
  assert.equal(detail().freshness.state, 'fresh');
});

test('W2A-04-06: cursor-less DB preserves caches on zero-change WAL write and evicts expired non-live GLM history under live activity', t => {
  const { db } = fixture(t);
  db.exec(`
    PRAGMA journal_mode=WAL;
    CREATE TABLE unrelated_scratch (id INTEGER);
    CREATE TABLE orchestration_v2_projection_runs (
      run_id TEXT PRIMARY KEY, thread_id TEXT, status TEXT, requested_at INTEGER, completed_at INTEGER, updated_at INTEGER, payload_json TEXT
    );
  `);
  const baseNow = 1_760_000_000_000;
  const threshold = 60_000;
  // Insert 1 live lead and 100 completed threads inside the initial window
  db.prepare('DELETE FROM orchestration_v2_projection_threads').run();
  const insThread = db.prepare('INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, ?, ?, ?)');
  const insRun = db.prepare('INSERT INTO orchestration_v2_projection_runs VALUES (?, ?, ?, ?, ?, ?, ?)');
  insThread.run('live-lead', 'Live Lead', 'glm-acp', baseNow, '{}');
  insRun.run('run-live', 'live-lead', 'running', baseNow, null, baseNow, '{}');
  for (let i = 0; i < 100; i++) {
    const at = baseNow - 30_000 + i * 10;
    insThread.run(`done-${i}`, `Done ${i}`, 'glm-acp', at, '{}');
    insRun.run(`run-done-${i}`, `done-${i}`, 'completed', at - 1000, at, at, '{}');
  }

  let wall = baseNow;
  t.mock.method(Date, 'now', () => wall);
  const { all } = StatementSync.prototype;
  let fullGlmQueries = 0;
  t.mock.method(StatementSync.prototype, 'all', function (...args) {
    if (this.sourceSQL.includes('SELECT gt.threadId,')) fullGlmQueries++;
    return all.apply(this, args);
  });

  // Initial load brings in 1 live + 100 completed threads
  const initial = t3.readT3AcpGlmSessions(threshold, { now: wall, source: 'hobotnica' });
  assert.equal(initial.length, 101);
  assert.equal(fullGlmQueries, 1);

  // Zero-change WAL write (unrelated table) after WAL floor: must NOT wipe cache
  db.exec('INSERT INTO unrelated_scratch VALUES (1)');
  wall += 2500;
  const afterNoop = t3.readT3AcpGlmSessions(threshold, { now: wall, source: 'hobotnica' });
  assert.equal(afterNoop.length, 101);
  assert.equal(fullGlmQueries, 1, 'cursor-less zero-change WAL write preserves db.glmDiscovery cache');

  // Advance past expiry for all 100 completed threads while live lead updates incrementally
  wall = baseNow + 90_000;
  db.prepare('UPDATE orchestration_v2_projection_threads SET updated_at = ? WHERE thread_id = ?').run(wall, 'live-lead');
  const afterExpiry = t3.readT3AcpGlmSessions(threshold, { now: wall, keepSessionIds: new Set(['zai-done-0']), source: 'hobotnica' });
  const ids = afterExpiry.map(s => s.agentId).sort();
  assert.deepEqual(ids, ['done-0', 'live-lead'], 'expired non-live threads evicted while live lead and keepSessionIds retained');
});

test('W2A-04-10 & 05-02: T3 GLM guards null exitCode, keeps newest assistant fallback, supports reduced run schema, unknown effort, and selectPendingTool', t => {
  const { db } = fixture(t);
  db.exec(`
    DELETE FROM orchestration_v2_projection_threads;
    DELETE FROM orchestration_v2_projection_messages;
    CREATE TABLE orchestration_v2_projection_runs (
      run_id TEXT PRIMARY KEY, thread_id TEXT, status TEXT, requested_at INTEGER, completed_at INTEGER, payload_json TEXT
    );
    CREATE TABLE orchestration_v2_projection_run_attempts (
      thread_id TEXT, run_id TEXT, provider TEXT, payload_json TEXT
    );
    CREATE TABLE orchestration_v2_projection_turn_items (
      thread_id TEXT, run_id TEXT, ordinal INTEGER, type TEXT, status TEXT, updated_at INTEGER, payload_json TEXT
    );
  `);
  const now = 1_760_000_000_000;
  db.prepare('INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, ?, ?, ?)').run(
    'glm-1', 'GLM Test', 'glm-acp', now,
    JSON.stringify({ modelSelection: { model: 'glm-5.4', options: [{ id: 'thought_level', value: 'bogus_level' }] } }),
  );
  // Reduced runs table deliberately omits `ordinal`
  db.prepare('INSERT INTO orchestration_v2_projection_runs VALUES (?, ?, ?, ?, ?, ?)').run(
    'run-1', 'glm-1', 'running', now - 1000, null, '{}',
  );
  db.prepare('INSERT INTO orchestration_v2_projection_run_attempts VALUES (?, ?, ?, ?)').run(
    'glm-1', 'run-1', 'glm-acp', JSON.stringify({ nativeThreadId: 'glm-native-1' }),
  );
  // Active AskUserQuestion followed by active run_command -> AskUserQuestion must win via selectPendingTool
  const insItem = db.prepare('INSERT INTO orchestration_v2_projection_turn_items VALUES (?, ?, ?, ?, ?, ?, ?)');
  insItem.run('glm-1', 'run-1', 1, 'command_execution', 'completed', now - 500, JSON.stringify({
    input: 'echo hello', exitCode: null, startedAt: now - 800, completedAt: now - 500, output: 'hello',
  }));
  insItem.run('glm-1', 'run-1', 2, 'dynamic_tool', 'running', now - 300, JSON.stringify({
    toolName: 'AskUserQuestion', input: { question: 'Proceed?' }, startedAt: now - 300,
  }));
  insItem.run('glm-1', 'run-1', 3, 'command_execution', 'running', now - 100, JSON.stringify({
    input: 'npm test', exitCode: null, startedAt: now - 100,
  }));
  // Multiple assistant messages in chronological order -> newest wins as lastMessage fallback
  const insMsg = db.prepare('INSERT INTO orchestration_v2_projection_messages VALUES (?, ?, ?, ?)');
  insMsg.run('glm-1', 'assistant', now - 900, JSON.stringify({ text: 'First older message' }));
  insMsg.run('glm-1', 'assistant', now - 200, JSON.stringify({ text: 'Newest assistant message' }));

  const [session] = t3.readT3AcpGlmSessions(null, { source: 'hobotnica' });
  assert.ok(session);
  assert.equal(session.reasoningEffort, null, 'unknown effort returns null');
  assert.equal(session.lastMessage, 'Newest assistant message', 'newest assistant message wins fallback');
  assert.equal(session.pendingTool, 'AskUserQuestion', 'blocked AskUserQuestion wins over newer active run_command');
  assert.equal(session.waitReason, 'question');

  const detail = t3.readT3AcpGlmSessionDetail('glm-native-1', { source: 'hobotnica' });
  assert.equal(detail.toolHistory[0].toolExitCode, undefined, 'null exitCode never coerced to 0');
});
