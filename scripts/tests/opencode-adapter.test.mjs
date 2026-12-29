import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { makeTempDir } from './support/tmp.mjs';
import './support/adapter-fixture-env.cjs';

const require = createRequire(import.meta.url);
const {
  ACTIVE_SESSION_CANDIDATE_SQL,
  buildOpenCodeSession,
  getOpenCodeTurnState,
} = require('../../claudeville/adapters/opencode.js')._test;

test('OpenCode only uses completion evidence from the current assistant step', () => {
  const completed = { type: 'text', role: 'assistant', data: { text: 'Checking.' }, messageCompleted: 100 };
  const stop = { type: 'step-finish', data: { reason: 'stop' }, timeCreated: 101 };
  const start = { type: 'step-start', timeCreated: 110 };
  const tool = { type: 'tool', data: { tool: 'read', state: { status: 'completed' } } };
  for (const later of [
    [{ type: 'step-finish', data: { reason: 'tool-calls' } }],
    [{ type: 'step-finish', data: { reason: 'tool_calls' } }, start],
    [tool], [start], [stop, start], [stop, tool],
  ]) {
    const parts = [completed, ...later];
    assert.equal(getOpenCodeTurnState(parts).turnState, 'working');
    const done = getOpenCodeTurnState([...parts, { ...completed, messageCompleted: 120 }]);
    assert.equal(done.turnState, 'awaiting_input');
    assert.equal(done.awaitingSince, 120);
  }
});

test('OpenCode discovers recent sessions and streaming parts without a per-session subquery', t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(`
    CREATE TABLE project (id TEXT PRIMARY KEY, worktree TEXT);
    CREATE TABLE session (
      id TEXT PRIMARY KEY, project_id TEXT, parent_id TEXT, directory TEXT, title TEXT, version TEXT,
      agent TEXT, model TEXT, cost REAL, tokens_input INTEGER, tokens_output INTEGER, tokens_reasoning INTEGER,
      tokens_cache_read INTEGER, tokens_cache_write INTEGER, time_created INTEGER, time_updated INTEGER, time_archived INTEGER
    );
    CREATE TABLE part (session_id TEXT, time_updated INTEGER, data TEXT);
    WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i + 1 FROM n WHERE i < 1500)
    INSERT INTO session (id, time_updated, time_archived)
      SELECT 's' || i, CASE WHEN i = 1 THEN 101 ELSE 1 END, CASE WHEN i = 3 THEN 1 END FROM n;
    WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i + 1 FROM n WHERE i < 100)
    INSERT INTO part SELECT id, CASE WHEN id IN ('s2', 's3') AND i = 100 THEN 102 ELSE 1 END, '{}'
      FROM session CROSS JOIN n;
    CREATE INDEX part_session_idx ON part(session_id);
  `);
  const params = { cutoff: 100, limit: 1024 };
  const plan = db.prepare('EXPLAIN QUERY PLAN ' + ACTIVE_SESSION_CANDIDATE_SQL).all(params);
  assert.doesNotMatch(plan.map(row => row.detail).join('\n'), /CORRELATED/);
  const query = db.prepare(ACTIVE_SESSION_CANDIDATE_SQL);
  assert.deepEqual(query.all(params).map(row => [row.id, row.latestActivity, row.partCount, row.partBytes]),
    [['s2', 102, 100, 200], ['s1', 101, 100, 200]]);
  const times = Array.from({ length: 5 }, () => {
    const start = performance.now();
    query.all(params);
    return performance.now() - start;
  });
  const median = times.sort((a, b) => a - b)[2];
  t.diagnostic(`1500 sessions, 150000 parts, median ${median.toFixed(2)} ms`);
  assert.ok(median < 15);
});

test('OpenCode prefers compacted session title over CLI profile agent and falls back to agent', t => {
  const now = Date.now();
  const baseRow = {
    id: 'ses_title',
    parent_id: null,
    directory: '/srv/app',
    title: '  Investigate   slow\nquery  ',
    agent: 'build',
    model: JSON.stringify({ providerID: 'deepseek', id: 'deepseek-v4-pro' }),
    cost: 0,
    tokens_input: 0,
    tokens_output: 0,
    tokens_reasoning: 0,
    tokens_cache_read: 0,
    tokens_cache_write: 0,
    time_updated: now,
    latestActivity: now,
  };

  const titled = buildOpenCodeSession(baseRow, [], now);
  assert.equal(titled.agentName, 'Investigate slow query');
  assert.equal(titled.name, 'Investigate slow query');

  const longTitle = 'A'.repeat(95);
  const truncated = buildOpenCodeSession({ ...baseRow, id: 'ses_long', title: longTitle }, [], now);
  assert.equal(truncated.agentName, `${'A'.repeat(77)}...`);

  const fallback = buildOpenCodeSession({ ...baseRow, id: 'ses_blank', title: '   ' }, [], now);
  assert.equal(fallback.agentName, 'build');
  assert.equal(fallback.name, 'build');

  for (const title of ['New session', 'New session - 2026-12-29T10:00:00.000Z']) {
    const placeholder = buildOpenCodeSession({ ...baseRow, title }, [], now);
    assert.equal(placeholder.agentName, 'build');
    assert.equal(placeholder.name, 'build');
  }
  const realTitle = 'New session persistence bug';
  const real = buildOpenCodeSession({ ...baseRow, title: realTitle }, [], now);
  assert.equal(real.agentName, realTitle);
  assert.equal(real.name, realTitle);

  const empty = buildOpenCodeSession({ ...baseRow, id: 'ses_empty', title: '', agent: '' }, [], now);
  assert.equal(empty.agentName, null);
  assert.equal(empty.name, null);

  // Verify live DB discovery and detail both follow the same naming priority.
  const root = makeTempDir('cv-opencode-title-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dbPath = path.join(root, 'opencode.db');
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`
      CREATE TABLE project (id TEXT PRIMARY KEY, worktree TEXT);
      CREATE TABLE session (
        id TEXT PRIMARY KEY, project_id TEXT, parent_id TEXT, directory TEXT, title TEXT, version TEXT,
        agent TEXT, model TEXT, cost REAL, tokens_input INTEGER, tokens_output INTEGER, tokens_reasoning INTEGER,
        tokens_cache_read INTEGER, tokens_cache_write INTEGER, time_created INTEGER, time_updated INTEGER, time_archived INTEGER
      );
      CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT);
      CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT);
      CREATE INDEX part_session_idx ON part(session_id);
    `);
    db.prepare('INSERT INTO project (id, worktree) VALUES (?, ?)').run('p1', '/srv/app');
    const insert = db.prepare(`
      INSERT INTO session (
        id, project_id, parent_id, directory, title, version, agent, model, cost,
        tokens_input, tokens_output, tokens_reasoning, tokens_cache_read, tokens_cache_write,
        time_created, time_updated, time_archived
      ) VALUES (?, ?, NULL, ?, ?, '1.15.3', ?, ?, 0, 0, 0, 0, 0, 0, ?, ?, NULL)
    `);
    const model = JSON.stringify({ providerID: 'deepseek', id: 'deepseek-v4-pro' });
    insert.run('ses_named', 'p1', '/srv/app', 'Audit adapter naming', 'build', model, now - 1000, now);
    insert.run('ses_profile', 'p1', '/srv/app', '   ', 'plan', model, now - 1000, now - 100);
  } finally {
    db.close();
  }

  const prevDb = process.env.CLAUDEVILLE_OPENCODE_DB;
  const prevState = process.env.CLAUDEVILLE_OPENCODE_STATE_DIR;
  const prevConfig = process.env.CLAUDEVILLE_OPENCODE_CONFIG_DIR;
  process.env.CLAUDEVILLE_OPENCODE_DB = dbPath;
  process.env.CLAUDEVILLE_OPENCODE_STATE_DIR = root;
  process.env.CLAUDEVILLE_OPENCODE_CONFIG_DIR = path.join(root, 'config');
  const opencodePath = require.resolve('../../claudeville/adapters/opencode.js');
  const priorModule = require.cache[opencodePath];
  delete require.cache[opencodePath];
  t.after(() => {
    require.cache[opencodePath]?.exports?.OpenCodeAdapter?.prototype?.invalidateCaches?.();
    if (priorModule) require.cache[opencodePath] = priorModule;
    else delete require.cache[opencodePath];
    if (prevDb === undefined) delete process.env.CLAUDEVILLE_OPENCODE_DB;
    else process.env.CLAUDEVILLE_OPENCODE_DB = prevDb;
    if (prevState === undefined) delete process.env.CLAUDEVILLE_OPENCODE_STATE_DIR;
    else process.env.CLAUDEVILLE_OPENCODE_STATE_DIR = prevState;
    if (prevConfig === undefined) delete process.env.CLAUDEVILLE_OPENCODE_CONFIG_DIR;
    else process.env.CLAUDEVILLE_OPENCODE_CONFIG_DIR = prevConfig;
  });

  const { OpenCodeAdapter } = require('../../claudeville/adapters/opencode.js');
  const adapter = new OpenCodeAdapter();
  const sessions = adapter.getActiveSessions(60_000);
  const named = sessions.find(s => s.sessionId === 'opencode-ses_named');
  const profile = sessions.find(s => s.sessionId === 'opencode-ses_profile');
  assert.equal(named?.agentName, 'Audit adapter naming');
  assert.equal(profile?.agentName, 'plan');
  assert.equal(adapter.getSessionDetail('opencode-ses_named', '/srv/app').agentName, 'Audit adapter naming');
  assert.equal(adapter.getSessionDetail('opencode-ses_profile', '/srv/app').agentName, 'plan');
  adapter.invalidateCaches();
});
