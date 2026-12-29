import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { DatabaseSync, StatementSync } from 'node:sqlite';
import test from 'node:test';
import { makeTempDir } from './support/tmp.mjs';
import './support/adapter-fixture-env.cjs';

const require = createRequire(import.meta.url);
const home = makeTempDir('cv-secondary-adapters-');
process.env.HOME = process.env.USERPROFILE = home;
process.env.CLAUDEVILLE_OPENCODE_DB = path.join(home, 'opencode.db');
process.env.CLAUDEVILLE_GLM_STATE_DIR = path.join(home, 'glm');
const { OpenCodeAdapter } = require('../../claudeville/adapters/opencode');
const { KimiAdapter } = require('../../claudeville/adapters/kimi');
const { GlmAdapter } = require('../../claudeville/adapters/glm');
const t3 = require('../../claudeville/adapters/t3code');
test.after(() => {
  t3.clearT3Cache();
  fs.rmSync(home, { recursive: true, force: true });
});

const windowMs = 120_000;

function countRows(t, pattern) {
  let count = 0;
  const { all } = StatementSync.prototype;
  t.mock.method(StatementSync.prototype, 'all', function (...args) {
    const rows = all.apply(this, args);
    if (pattern.test(this.sourceSQL)) count += rows.length;
    return rows;
  });
  return () => count;
}

test('OpenCode keeps deltas through overflow, WAL bursts, promotions and archives', t => {
  const adapter = new OpenCodeAdapter();
  const db = new DatabaseSync(process.env.CLAUDEVILLE_OPENCODE_DB);
  t.after(() => { adapter.invalidateCaches(); db.close(); });
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  db.exec(`
    PRAGMA journal_mode=WAL;
    PRAGMA wal_autocheckpoint=0;
    CREATE TABLE project (id TEXT PRIMARY KEY, worktree TEXT);
    CREATE TABLE session (id TEXT PRIMARY KEY, parent_id, project_id, directory, title, version, agent, model,
      cost, tokens_input, tokens_output, tokens_reasoning, tokens_cache_read, tokens_cache_write,
      time_created INTEGER, time_updated INTEGER, time_archived INTEGER);
    CREATE TABLE part (id TEXT PRIMARY KEY, session_id TEXT, message_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT);
    CREATE INDEX part_session ON part(session_id, time_created);
    CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT);
    CREATE INDEX message_session ON message(session_id, time_created);
    WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x < 1025)
      INSERT INTO session(id,time_updated) SELECT 's'||x,${now}-x FROM n;
    INSERT INTO part SELECT id,id,NULL,time_updated,time_updated,'{"type":"text","text":"first"}' FROM session;
  `);
  const list = () => adapter.getActiveSessions(windowMs);
  const rows = countRows(t, /AS part_type/);
  const first = list();
  assert.equal(first.length, 1024);
  assert.equal(first.at(-1).agentId, 's1024');
  assert.equal(rows(), 1024);
  const stream = db.prepare('UPDATE part SET time_updated=?, data=? WHERE id=?');
  stream.run(now + 1, '{"type":"text","text":"second"}', 's1');
  adapter.invalidateCachesForDirty({ path: process.env.CLAUDEVILLE_OPENCODE_DB + '-wal' });
  now += 1999;
  assert.equal(list()[0].lastMessage, 'first');
  stream.run(now, '{"type":"text","text":"third"}', 's1');
  now++;
  assert.equal(list()[0].lastMessage, 'third');
  assert.equal(rows(), 1025, 'only one visible session was reprojected');
  stream.run(now, '{"type":"text","text":"promoted"}', 's1025');
  now += 2000;
  const promoted = list();
  assert.equal(promoted[0].lastMessage, 'promoted');
  assert.equal(promoted.at(-1).agentId, 's1023');
  assert.equal(rows(), 1026);
  db.exec("UPDATE session SET time_archived=1 WHERE id='s1025'");
  now += 2000;
  assert.equal(list().at(-1).agentId, 's1024');
  assert.equal(rows(), 1027);
  now += windowMs;
  assert.deepEqual(list(), []);

  // A session with an old time_updated is promoted when a part updates within the window,
  // revalidates pending tool status on same-ms collisions, and ages dialogue past 90s on cached reads.
  const staleSessionAt = now - windowMs * 2;
  db.prepare('INSERT INTO session (id, time_updated) VALUES (?, ?)').run('part-only', staleSessionAt);
  db.prepare('INSERT INTO message VALUES (?, ?, ?, ?, ?)').run('m-part', 'part-only', now, now, JSON.stringify({ role: 'assistant' }));
  db.prepare('INSERT INTO part VALUES (?, ?, ?, ?, ?, ?)').run(
    'p-tool', 'part-only', 'm-part', now, now,
    JSON.stringify({ type: 'tool', tool: 'bash', state: { status: 'pending', input: { description: 'Run check' } } }),
  );
  now += 2000;
  const fresh = list().find(s => s.agentId === 'part-only');
  assert.ok(fresh, 'fresh part promotes a session whose own time_updated is older than cutoff');
  assert.equal(fresh.turnState, 'tool_pending');
  assert.ok(fresh.dialogue?.text);
  // Same-ms in-place tool completion on the pending part must be revalidated.
  db.prepare('UPDATE part SET data=? WHERE id=?').run(
    JSON.stringify({ type: 'tool', tool: 'bash', state: { status: 'completed', input: { description: 'Run check' } } }),
    'p-tool',
  );
  now += 2000;
  const completed = list().find(s => s.agentId === 'part-only');
  assert.equal(completed.turnState, 'working');
  // Advancing past 90s DIALOGUE_MAX_AGE_MS without changing the DB expires dialogue on cached read.
  now += 95_000;
  const aged = list().find(s => s.agentId === 'part-only');
  assert.ok(aged);
  assert.equal(aged.dialogue, null);
});

test('Kimi advances a multi-pass wire alongside 256 other active wires', () => {
  const dir = path.join(home, '.kimi-code', 'sessions', 'work', 'team');
  const agents = path.join(dir, 'agents');
  const usage = output => JSON.stringify({ type: 'usage.record', usage: { output } }) + '\n';
  const wires = [];
  for (let i = 0; i < 257; i++) {
    const agent = path.join(agents, i === 0 ? 'main' : 'agent-' + i);
    fs.mkdirSync(agent, { recursive: true });
    const wire = path.join(agent, 'wire.jsonl');
    fs.writeFileSync(wire, usage(1));
    wires.push(wire);
  }
  fs.writeFileSync(path.join(dir, 'state.json'), '{}');
  // Make the first cursor cross the shared reader's 8 MiB scan boundary.
  const first = fs.readdirSync(agents, { withFileTypes: true })[0].name;
  const large = path.join(agents, first, 'wire.jsonl');
  fs.appendFileSync(large, (JSON.stringify({ pad: 'x'.repeat(1024) }) + '\n').repeat(8192) + usage(2));
  const adapter = new KimiAdapter();
  const list = () => adapter.getActiveSessions(windowMs);
  const initial = list();
  assert.equal(initial.length, wires.length);
  assert.equal(initial.find(s => s.agentId === first).tokenUsage.availability, 'unavailable');
  for (const wire of wires) fs.appendFileSync(wire, usage(4));
  const before = adapter.getPerfStats().usageScanBytes;
  const advanced = list();
  assert.equal(advanced.length, wires.length);
  for (const session of advanced) {
    assert.equal(session.tokenUsage.output, session.agentId === first ? 7 : 5);
  }
  assert.equal(adapter.getPerfStats().usageCursors, wires.length);
  assert.ok(adapter.getPerfStats().usageScanBytes - before < 512 * 1024, 'reuses the partial sum');
});

test('GLM ignores stale completed runs after a bulk metadata refresh and releases idle projections', t => {
  const file = t3.t3StateDbPath();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  t.after(() => { t3.clearT3Cache(); db.close(); });
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const old = now - 3_600_000;
  db.exec(`
    CREATE TABLE orchestration_events (sequence INTEGER PRIMARY KEY, stream_id TEXT, aggregate_kind TEXT);
    CREATE TABLE orchestration_v2_projection_metadata (projection_name TEXT, last_sequence INTEGER);
    INSERT INTO orchestration_v2_projection_metadata VALUES ('thread-projections',1);
    CREATE TABLE orchestration_v2_projection_threads (
      thread_id TEXT PRIMARY KEY, title TEXT, default_provider TEXT, updated_at INTEGER, payload_json TEXT);
    CREATE TABLE orchestration_v2_projection_runs (
      thread_id TEXT, run_id TEXT, status TEXT, completed_at INTEGER, ordinal INTEGER);
    CREATE TABLE orchestration_v2_projection_turn_items (
      thread_id TEXT, ordinal INTEGER, type TEXT, updated_at INTEGER, payload_json TEXT);
    CREATE INDEX by_thread ON orchestration_v2_projection_turn_items(thread_id, ordinal);
    WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x < 20)
      INSERT INTO orchestration_v2_projection_threads SELECT 't'||x,'old','glm-acp',${now},'{}' FROM n;
    INSERT INTO orchestration_v2_projection_runs SELECT thread_id,thread_id,'completed',${old},1
      FROM orchestration_v2_projection_threads;
    WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x < 100)
      INSERT INTO orchestration_v2_projection_turn_items
      SELECT thread_id,x,'assistant_message',${old},'{"text":"stale"}' FROM orchestration_v2_projection_threads, n;
    INSERT INTO orchestration_v2_projection_threads VALUES ('live','quiet','glm-acp',${old},'{}');
    INSERT INTO orchestration_v2_projection_runs VALUES ('live','active','running',NULL,1);
    INSERT INTO orchestration_v2_projection_turn_items VALUES ('live',1,'assistant_message',${old},'{"text":"working"}');
  `);
  const rows = countRows(t, /FROM orchestration_v2_projection_turn_items\s+WHERE/i);
  const adapter = new GlmAdapter();
  const list = () => adapter.getActiveSessions(windowMs);
  assert.deepEqual(list().map(s => s.lastMessage), ['working']);
  assert.equal(rows(), 1);
  db.exec(`
    UPDATE orchestration_v2_projection_threads SET updated_at=${now + 1} WHERE thread_id='t1';
    INSERT INTO orchestration_events VALUES (2,'t1','thread');
    UPDATE orchestration_v2_projection_metadata SET last_sequence=2;
  `);
  assert.equal(list()[0].lastMessage, 'working');
  assert.equal(rows(), 1, 'updating stale metadata also skips history on a delta');
  db.exec(`
    UPDATE orchestration_v2_projection_runs SET status='completed', completed_at=${now} WHERE thread_id='live';
    INSERT INTO orchestration_events VALUES (3,'live','thread');
    UPDATE orchestration_v2_projection_metadata SET last_sequence=3;
  `);
  assert.equal(list()[0].turnState, 'awaiting_input');
  now += windowMs + 1;
  assert.deepEqual(list(), []);
  const discovery = t3._test.cachedStateQuery(file, 'inspect', state => state.glmDiscovery, null);
  assert.ok([...discovery.values()].every(entry => !entry.records.length));
  assert.equal(adapter.getSessionDetail('zai-t1').agentName, 'old');
  assert.equal(adapter.getActiveSessions(7_200_000).length, 21, 'widening the window can recover expired sessions');

  db.exec(`
    CREATE TABLE orchestration_v2_projection_run_attempts (thread_id TEXT, provider TEXT, payload_json TEXT);
    INSERT INTO orchestration_v2_projection_run_attempts VALUES ('t1','glm-acp','{"nativeThreadId":"parent"}');
    INSERT INTO orchestration_v2_projection_threads VALUES
      ('helper','helper','codex',${now},'{"lineage":{"parentThreadId":"t1"}}');
    INSERT INTO orchestration_v2_projection_runs VALUES ('helper','running','running',NULL,1);
  `);
  const parents = list();
  assert.deepEqual(parents.map(session => session.sessionId), ['zai-parent']);
  assert.equal(parents[0].backgroundPending.count, 1);
});
