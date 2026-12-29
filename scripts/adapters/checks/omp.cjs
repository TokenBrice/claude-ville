#!/usr/bin/env node

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
require('../../tests/support/adapter-fixture-env.cjs');
const { withTempDir, writeTextFile } = require('./helpers.cjs');

function run() {
  withTempDir('claudeville-omp-outcomes-fixture-', (ompRoot) => {
    const { normalizeSession } = require('../../../claudeville/adapters');
    const { OmpAdapter } = require('../../../claudeville/adapters/omp');

    const fixtureAt = Date.parse('2026-09-01T12:00:07.000Z');
    const sessionsDir = path.join(ompRoot, '.omp', 'agent', 'sessions');
    const transcriptPath = path.join(sessionsDir, '-fixture-project', '2026-09-01T12-00-00-000Z_outcomes-fixture.jsonl');
    const content = fs.readFileSync(path.join(__dirname, '..', 'fixtures', 'omp', 'tool-results-session-exit.jsonl'), 'utf8')
      .replaceAll('__PROJECT__', path.join(ompRoot, 'project'));
    writeTextFile(transcriptPath, content);
    fs.utimesSync(transcriptPath, new Date(fixtureAt), new Date(fixtureAt));

    const adapter = new OmpAdapter({ sessionsDir, now: () => fixtureAt });
    try {
      const sessions = adapter.getActiveSessions(10 * 60 * 1000).map(session => normalizeSession(session));
      const session = sessions.find(item => item.sessionId === 'omp-outcomes-fixture');
      assert.ok(session, 'OMP fixture must be discovered');
      assert.equal(session.sessionEndedAt, fixtureAt);
      assert.equal(session.turnState, 'awaiting_input');
      assert.equal(session.pendingTool, null);
      assert.deepEqual(session.lastResults.map(result => [result.tool, result.detail, result.exitCode, result.durationMs]), [
        ['read', 'example.js', null, 3000],
        ['bash', 'npm test', 1, 2000],
        ['bash', 'npm run build', 0, 1000],
      ]);
      assert.ok(session.lastResults.every(result => result.source === 'transcript'));
      assert.deepEqual(adapter.getActiveSessions(10 * 60 * 1000)[0].lastResults, session.lastResults);
    } finally {
      adapter.shutdown();
    }
  });
}

if (require.main === module) run();

module.exports = { name: 'omp', run };
