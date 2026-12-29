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
const { mergeUnpushedGitEvents } = require('../../claudeville/adapters/gitEvents');

function fixture(t) {
  const home = makeTempDir('cv-provider-poll-');
  const previous = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, CLAUDEVILLE_OPENCODE_DB: process.env.CLAUDEVILLE_OPENCODE_DB };
  process.env.HOME = process.env.USERPROFILE = home;
  process.env.CLAUDEVILLE_OPENCODE_DB = path.join(home, 'opencode.db');
  t.after(() => {
    t3.clearT3Cache();
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    fs.rmSync(home, { recursive: true, force: true });
  });
  return home;
}

// Count materialized rows, not elapsed time. A scan of unchanged transcripts
// must not be hidden by a fast machine or SQLite's page cache.
function trackRows(t, pattern) {
  const stats = { prepares: 0, rows: 0 };
  const { prepare } = DatabaseSync.prototype;
  const { all } = StatementSync.prototype;
  t.mock.method(DatabaseSync.prototype, 'prepare', function (sql) {
    if (pattern.test(sql)) stats.prepares++;
    return prepare.call(this, sql);
  });
  t.mock.method(StatementSync.prototype, 'all', function (...args) {
    const rows = all.apply(this, args);
    if (pattern.test(this.sourceSQL)) stats.rows += rows.length;
    return rows;
  });
  return stats;
}

for (const journal of [true, false]) {
  test(`T3 refreshes a single thread by ${journal ? 'sequence' : 'projection watermark'} and drops deleted rows`, t => {
    fixture(t);
    const file = t3.t3StateDbPath();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const db = new DatabaseSync(file);
    try {
      db.exec(`
        CREATE TABLE orchestration_v2_projection_threads (
          thread_id TEXT PRIMARY KEY, title TEXT, default_provider TEXT, updated_at INTEGER, payload_json TEXT);
        CREATE TABLE orchestration_v2_projection_messages (
          thread_id TEXT, role TEXT, created_at INTEGER, updated_at INTEGER, payload_json TEXT);
        CREATE INDEX messages_by_thread ON orchestration_v2_projection_messages(thread_id, created_at);
        WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x < 110)
          INSERT INTO orchestration_v2_projection_threads SELECT 't'||x,'name '||x,'acpRegistry_glm_agent',100,'{}' FROM n;
        INSERT INTO orchestration_v2_projection_messages SELECT thread_id,'user',100,100,'{"text":"first"}'
          FROM orchestration_v2_projection_threads;
      `);
      if (journal) db.exec(`
        CREATE TABLE orchestration_events (sequence INTEGER PRIMARY KEY, stream_id TEXT, aggregate_kind TEXT);
        INSERT INTO orchestration_events VALUES (1,'t1','thread');
      `);
      const stats = trackRows(t, /AS threadId, role AS role/);
      const list = () => t3.readT3AcpGlmSessions(null, { source: 't3' });
      assert.equal(list().length, 110);
      assert.equal(stats.rows, 110);
      assert.equal(list().length, 110);
      assert.equal(stats.rows, 110);
      for (const n of [2, 3]) {
        db.exec(`BEGIN;
          UPDATE orchestration_v2_projection_messages SET updated_at=10${n}, payload_json='{"text":"pass ${n}"}' WHERE thread_id='t1';
          ${journal ? `INSERT INTO orchestration_events VALUES (${n},'t1','thread');` : ''}
          COMMIT;`);
        assert.equal(list().find(row => row.agentId === 't1').lastPrompt, 'pass ' + n);
        assert.equal(stats.rows, 110 + n - 1);
      }
      assert.equal(stats.prepares, 2, 'one bulk statement and one reused single-thread statement');
      assert.equal(t3.readT3AcpGlmSessionDetail('t1').messages.at(-1).text, 'pass 3');
      db.exec("DELETE FROM orchestration_v2_projection_threads WHERE thread_id='t1'");
      assert.equal(list().length, 109);
      db.exec('DELETE FROM orchestration_v2_projection_threads; VACUUM');
      assert.deepEqual(list(), []);
    } finally { db.close(); }
    fs.unlinkSync(file);
    assert.deepEqual(t3.readT3AcpGlmSessions(null), []);
  });
}

test('OpenCode only projects dirty parts, refreshes streamed output, and releases replaced databases', t => {
  const home = fixture(t);
  const file = process.env.CLAUDEVILLE_OPENCODE_DB;
  const { OpenCodeAdapter } = require('../../claudeville/adapters/opencode');
  const adapter = new OpenCodeAdapter();
  const db = new DatabaseSync(file);
  const now = Date.now();
  try {
    db.exec(`
      PRAGMA journal_mode=WAL;
      CREATE TABLE project (id TEXT PRIMARY KEY, worktree TEXT);
      CREATE TABLE session (id TEXT PRIMARY KEY, parent_id, project_id, directory, title, version, agent, model,
        cost, tokens_input, tokens_output, tokens_reasoning, tokens_cache_read, tokens_cache_write,
        time_created INTEGER, time_updated INTEGER, time_archived INTEGER);
      CREATE TABLE part (id TEXT PRIMARY KEY, session_id TEXT, message_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT);
      CREATE INDEX part_session ON part(session_id, time_created);
      CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, data TEXT);
      WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x < 105)
        INSERT INTO session(id,time_updated) SELECT 's'||x,${now} FROM n;
      INSERT INTO part SELECT id,id,NULL,${now},${now},'{"type":"text","text":"first"}' FROM session;
    `);
    const list = () => adapter.getActiveSessions(120_000);
    const stats = trackRows(t, /AS part_type/);
    assert.equal(list().length, 105);
    assert.equal(stats.rows, 105);
    assert.equal(list().length, 105);
    db.exec(`INSERT INTO part VALUES ('new','s1',NULL,${now + 1},${now + 1},'{"type":"text","text":"new"}')`);
    assert.equal(list()[0].lastMessage, 'new');
    assert.equal(stats.rows, 107);
    db.exec(`UPDATE part SET data='{"type":"text","text":"streamed"}', time_updated=${now + 2} WHERE id='new'`);
    assert.equal(list()[0].lastMessage, 'streamed');
    assert.equal(stats.rows, 109);
    assert.equal(stats.prepares, 1);
    db.exec("UPDATE session SET directory='/srv/app', parent_id=iif(id='s3','s1',NULL) WHERE id IN ('s1','s3')");
    assert.equal(adapter.getSessionDetail('opencode-s1').resumeCommand, "cd '/srv/app' && opencode --session s1");
    assert.equal(adapter.getSessionDetail('opencode-s3').resumeCommand, null);
    db.exec("DELETE FROM part WHERE id='new'; DELETE FROM session WHERE id='s2'");
    assert.equal(list().find(row => row.agentId === 's1').lastMessage, 'first');
    assert.equal(list().length, 104);
    const add = db.prepare("INSERT INTO part VALUES (?, 's1', NULL, ?, ?, ?)");
    const old = now - 300000;
    const tool = (name, state) => JSON.stringify({ type: 'tool', tool: name, state });
    add.run('commit', old, old, tool('bash', {
      status: 'completed', input: { command: 'git commit -m hello', workdir: home },
      output: '[main abc1234] hello', metadata: { exit: 0 },
    }));
    add.run('failed', old + 1, old + 1, tool('bash', { status: 'error', metadata: { exit: 5, stderr: 'bad' } }));
    add.run('running', old + 2, old + 2, tool('bash', { status: 'running' }));
    add.run('blocked', old + 3, old + 3, tool('question', { status: 'pending' }));
    const blocked = () => list().find(row => row.agentId === 's1');
    assert.equal(blocked().waitReason, 'question');
    assert.equal(blocked().pendingSince, old + 3);
    assert.equal(blocked().gitEvents[0].sha, 'abc1234');
    assert.equal(blocked().gitEvents[0].cwd, home);
    assert.equal(adapter.getSessionDetail('opencode-s1').toolHistory[1].toolStderr, 'bad');
    db.exec("UPDATE session SET title='changed' WHERE id='s3'");
    assert.equal(blocked().pendingTool, 'question', 'unchanged session retains its old wait across another write');
    db.exec(`
      ALTER TABLE message ADD COLUMN time_created INTEGER;
      ALTER TABLE message ADD COLUMN time_updated INTEGER;
      INSERT INTO message VALUES ('reply','s1','{"role":"assistant"}',${old},${old});
      UPDATE part SET message_id='reply' WHERE id='blocked';
    `);
    assert.equal(blocked().pendingTool, 'question');
    db.prepare('UPDATE message SET data=?, time_updated=? WHERE id=?').run(JSON.stringify({
      role: 'assistant', error: { name: 'MessageAbortedError' }, time: { completed: now },
    }), now, 'reply');
    assert.equal(blocked().turnState, 'awaiting_input');
    assert.equal(blocked().awaitingSince, now);
    assert.equal(blocked().pendingTool, null);
    db.exec(`INSERT INTO message VALUES ('next','s1','{"role":"assistant"}',${now},${now})`);
    assert.equal(blocked().pendingTool, 'question', 'only an error on the newest message can end the turn');
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    assert.equal(list().length, 104);
  } finally { db.close(); }
  fs.renameSync(file, path.join(home, 'old.db'));
  assert.deepEqual(adapter.getActiveSessions(120_000), []);
  adapter.invalidateCaches();
});

test('commit index consumes the earliest compatible candidate across SHA, text and command buckets', () => {
  const event = (id, fields) => ({ id, type: 'commit', ts: 1000000, project: '/repo', ...fields });
  const inferred = [
    event('other', { sha: '123456789', project: '/elsewhere' }),
    event('subject', { label: 'A sufficiently long subject line', branch: 'subject' }),
    event('collision', { sha: '1234567abcdef', branch: 'other' }),
    event('full', { sha: '123456789abcdef', branch: 'full' }),
    event('command', { commandHash: 'same', branch: 'command', ts: 0 }),
  ];
  const observed = [
    event('a', { sha: '123456789', label: 'A sufficiently long' }),
    event('b', { sha: '123456789' }),
    event('c', { commandHash: 'same' }),
  ];
  const merged = mergeUnpushedGitEvents(observed, inferred);
  assert.deepEqual(merged.map(row => row.id), ['a', 'b', 'c', 'other', 'collision']);
  assert.deepEqual(merged.slice(0, 3).map(row => row.branch), ['subject', 'full', 'command']);
  assert.equal(merged[1].sha, '123456789abcdef');
});

test('unchanged Kimi folds survive shared tail eviction and refresh on append, rewrite, shrink and rotation', t => {
  const root = fixture(t);
  const dir = path.join(root, '.kimi-code', 'sessions', 'work', 'session');
  const wireDir = path.join(dir, 'agents', 'main');
  fs.mkdirSync(wireDir, { recursive: true });
  const wire = path.join(wireDir, 'wire.jsonl');
  const usage = n => JSON.stringify({ type: 'usage.record', usage: { output: n } }) + '\n';
  fs.writeFileSync(wire, usage(1));
  fs.writeFileSync(path.join(dir, 'state.json'), '{"isCustomTitle":true,"title":"Archivist"}');
  const { KimiAdapter } = require('../../claudeville/adapters/kimi');
  const { clearTailCache, getTailCacheDiagnostics } = require('../../claudeville/adapters/shared');
  const adapter = new KimiAdapter();
  const total = () => adapter.getActiveSessions(120_000)[0].tokenUsage.output;
  assert.equal(total(), 1);
  clearTailCache('kimi');
  const before = getTailCacheDiagnostics().parsed.bytesRead;
  assert.equal(total(), 1);
  assert.equal(getTailCacheDiagnostics().parsed.bytesRead, before);
  fs.appendFileSync(wire, usage(2));
  assert.equal(total(), 3);
  fs.writeFileSync(wire, usage(4) + usage(5) + usage(6));
  assert.equal(total(), 15);
  fs.writeFileSync(wire, usage(7));
  assert.equal(total(), 7);
  fs.renameSync(wire, wire + '.old');
  fs.writeFileSync(wire, usage(8));
  assert.equal(total(), 8);
  fs.appendFileSync(wire, '{}\n'.repeat(6000) + usage(9));
  assert.equal(total(), 17);
  assert.equal(adapter.getActiveSessions(120_000)[0].userNamed, true);
  assert.equal(adapter.getSessionDetail('kimi-session').tokenUsage.output, 17);
});

test('Codex folds reuse stable rollouts and only parse the appended session name', t => {
  const home = fixture(t);
  const dir = path.join(home, '.codex', 'sessions', '2026', '12', '01');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'rollout-thread.jsonl');
  const index = path.join(home, '.codex', 'session_index.jsonl');
  const name = value => JSON.stringify({ id: 'thread', thread_name: value }) + '\n';
  fs.writeFileSync(file, JSON.stringify({ type: 'session_meta', payload: { id: 'thread' } }) + '\n');
  fs.writeFileSync(index, name('first').repeat(2000));
  const { CodexAdapter } = require('../../claudeville/adapters/codex');
  const { clearTailCache, getJsonlDiagnostics, getTailCacheDiagnostics } = require('../../claudeville/adapters/shared');
  const adapter = new CodexAdapter();
  const session = () => adapter.getActiveSessions(120_000)[0];
  assert.equal(session().agentName, 'first');
  clearTailCache('codex');
  const lines = getJsonlDiagnostics().codex.parsedLines;
  const before = getTailCacheDiagnostics().parsed.bytesRead;
  fs.appendFileSync(index, name('second'));
  assert.equal(session().agentName, 'second');
  assert.equal(getJsonlDiagnostics().codex.parsedLines, lines + 1);
  assert.equal(getTailCacheDiagnostics().parsed.bytesRead, before);
  fs.writeFileSync(index, name('reset'));
  assert.equal(session().agentName, 'reset');
});

test('Grok invalidates sparse updates when only the chat fallback changes', t => {
  const home = fixture(t);
  const dir = path.join(home, '.grok', 'sessions', 'work', 'session');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'summary.json'), JSON.stringify({ info: { id: 's' }, updated_at: new Date().toISOString() }));
  fs.writeFileSync(path.join(dir, 'updates.jsonl'), '{}\n');
  const chat = path.join(dir, 'chat_history.jsonl');
  const line = content => JSON.stringify({ type: 'assistant', content }) + '\n';
  fs.writeFileSync(chat, line('before'));
  const { GrokAdapter } = require('../../claudeville/adapters/grok');
  const adapter = new GrokAdapter();
  const message = () => adapter.getActiveSessions(120_000)[0].lastMessage;
  assert.equal(message(), 'before');
  fs.appendFileSync(chat, line('after'));
  assert.equal(message(), 'after');
  fs.writeFileSync(chat, line('reset'));
  assert.equal(message(), 'reset');
});

test('GLM lists reuse the snapshot and defer detail messages until requested', t => {
  const home = fixture(t);
  const dir = path.join(home, '.local', 'state', 'glm-acp-agent', 'sessions');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'sample.json');
  const write = text => fs.writeFileSync(file, JSON.stringify({ title: 'Scout', titleRenamed: true, messages: [{ role: 'assistant', content: text }] }));
  write('before');
  const { GlmAdapter } = require('../../claudeville/adapters/glm');
  const adapter = new GlmAdapter();
  const { openSync } = fs;
  let opens = 0;
  t.mock.method(fs, 'openSync', function (name, ...args) {
    if (name === file) opens++;
    return openSync(name, ...args);
  });
  const list = () => adapter.getActiveSessions(120_000);
  assert.equal(list()[0].lastMessage, 'before');
  assert.equal(list()[0].userNamed, true);
  assert.equal(opens, 1);
  assert.equal(adapter.getSessionDetail('zai-sample').messages[0].text, 'before');
  assert.equal(opens, 2);
  write('after');
  assert.equal(list()[0].lastMessage, 'after');
});
