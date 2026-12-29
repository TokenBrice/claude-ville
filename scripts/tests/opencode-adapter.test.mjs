import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';

const require = createRequire(import.meta.url);
const { ACTIVE_SESSION_CANDIDATE_SQL, getOpenCodeTurnState } = require('../../claudeville/adapters/opencode.js')._test;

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
