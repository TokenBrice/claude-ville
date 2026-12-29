#!/usr/bin/env node

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
require('../../tests/support/adapter-fixture-env.cjs');
const { withTempDir } = require('./helpers.cjs');

function buildOpenCodeFixture(root) {
  const stateDir = path.join(root, 'state');
  const configDir = path.join(root, 'config');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(path.join(configDir, 'agents'), { recursive: true });

  const dbPath = path.join(stateDir, 'opencode.db');
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`
      CREATE TABLE project (
        id text PRIMARY KEY,
        worktree text NOT NULL,
        time_created integer NOT NULL,
        time_updated integer NOT NULL,
        sandboxes text NOT NULL
      );
      CREATE TABLE session (
        id text PRIMARY KEY,
        project_id text NOT NULL,
        parent_id text,
        slug text NOT NULL,
        directory text NOT NULL,
        title text NOT NULL,
        version text NOT NULL,
        time_created integer NOT NULL,
        time_updated integer NOT NULL,
        time_archived integer,
        agent text,
        model text,
        cost real DEFAULT 0 NOT NULL,
        tokens_input integer DEFAULT 0 NOT NULL,
        tokens_output integer DEFAULT 0 NOT NULL,
        tokens_reasoning integer DEFAULT 0 NOT NULL,
        tokens_cache_read integer DEFAULT 0 NOT NULL,
        tokens_cache_write integer DEFAULT 0 NOT NULL
      );
      CREATE TABLE message (
        id text PRIMARY KEY,
        session_id text NOT NULL,
        time_created integer NOT NULL,
        time_updated integer NOT NULL,
        data text NOT NULL
      );
      CREATE TABLE part (
        id text PRIMARY KEY,
        message_id text NOT NULL,
        session_id text NOT NULL,
        time_created integer NOT NULL,
        time_updated integer NOT NULL,
        data text NOT NULL
      );
      CREATE INDEX part_session_idx ON part(session_id);
    `);

    const now = Date.now();
    db.prepare('INSERT INTO project (id, worktree, time_created, time_updated, sandboxes) VALUES (?, ?, ?, ?, ?)').run(
      'proj_fixture',
      '/tmp/claude-ville',
      now,
      now,
      '{}',
    );

    const insertSession = db.prepare(`
      INSERT INTO session (
        id, project_id, parent_id, slug, directory, title, version, time_created, time_updated,
        agent, model, cost, tokens_input, tokens_output, tokens_reasoning, tokens_cache_read, tokens_cache_write
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    insertSession.run(
      'ses_parent', 'proj_fixture', null, 'parent', '/tmp/claude-ville', 'Fixture parent', '1.15.3',
      now - 5000, now, 'build', JSON.stringify({ id: 'deepseek-v4-pro', providerID: 'deepseek' }),
      0.01, 100, 20, 3, 400, 0,
    );
    insertSession.run(
      'ses_child', 'proj_fixture', 'ses_parent', 'child', '/tmp/claude-ville', 'Fixture child', '1.15.3',
      now - 4000, now - 1000, 'deepseekV4-flash', JSON.stringify({ id: 'deepseek-v4-flash', providerID: 'deepseek', variant: 'default' }),
      0.002, 12, 4, 0, 30, 0,
    );

    const insertMessage = db.prepare('INSERT INTO message (id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?)');
    const insertPart = db.prepare('INSERT INTO part (id, message_id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?)');
    insertMessage.run('msg_user', 'ses_parent', now - 4500, now - 4500, JSON.stringify({ role: 'user' }));
    insertPart.run('prt_user', 'msg_user', 'ses_parent', now - 4400, now - 4400, JSON.stringify({ type: 'text', text: 'Please commit.' }));
    insertMessage.run('msg_assistant', 'ses_parent', now - 3000, now, JSON.stringify({ role: 'assistant' }));
    insertPart.run('prt_tool', 'msg_assistant', 'ses_parent', now - 2500, now - 2000, JSON.stringify({
      type: 'tool',
      tool: 'bash',
      callID: 'call_fixture',
      state: {
        status: 'completed',
        input: { description: 'Commit fixture', command: 'git commit -m "fixture"' },
        metadata: { exit: 0 },
        time: { end: now - 2000 },
      },
    }));
    insertPart.run('prt_step', 'msg_assistant', 'ses_parent', now - 1500, now - 1500, JSON.stringify({
      type: 'step-finish',
      tokens: { total: 520 },
    }));
    insertPart.run('prt_text', 'msg_assistant', 'ses_parent', now - 1000, now - 900, JSON.stringify({ type: 'text', text: 'Done.' }));

    insertMessage.run('msg_child', 'ses_child', now - 2000, now - 1000, JSON.stringify({ role: 'assistant' }));
    insertPart.run('prt_child_tool', 'msg_child', 'ses_child', now - 1500, now - 1000, JSON.stringify({
      type: 'tool',
      tool: 'todowrite',
      state: { status: 'pending', input: { description: 'Update todos' } },
    }));

    insertSession.run(
      'ses_flash', 'proj_fixture', null, 'flash', '/tmp/claude-ville', 'Fixture flash', '1.15.3',
      now - 3000, now - 500, 'build', JSON.stringify({ id: 'deepseek-flash', providerID: 'deepseek' }),
      0.001, 8, 2, 0, 0, 0,
    );
    insertMessage.run('msg_flash', 'ses_flash', now - 2000, now - 500, JSON.stringify({ role: 'assistant' }));
    insertPart.run('prt_flash_text', 'msg_flash', 'ses_flash', now - 600, now - 500, JSON.stringify({ type: 'text', text: 'Flash ready.' }));
  } finally {
    db.close();
  }

  return { stateDir, configDir, dbPath };
}

function run() {
  withTempDir('cv-opencode-fixture-', (root) => {
    const fixture = buildOpenCodeFixture(root);
    process.env.CLAUDEVILLE_OPENCODE_STATE_DIR = fixture.stateDir;
    process.env.CLAUDEVILLE_OPENCODE_CONFIG_DIR = fixture.configDir;
    process.env.CLAUDEVILLE_OPENCODE_DB = fixture.dbPath;

    const { getSessionDetailByProvider } = require('../../../claudeville/adapters');
    const { OpenCodeAdapter, _test: openCodeTest } = require('../../../claudeville/adapters/opencode');

    const adapter = new OpenCodeAdapter();
    const threshold = 10 * 60 * 1000;
    assert.equal(adapter.isAvailable(), true);

    const planDb = new DatabaseSync(fixture.dbPath, { readOnly: true });
    try {
      const plan = planDb.prepare(`EXPLAIN QUERY PLAN ${openCodeTest.ACTIVE_SESSION_CANDIDATE_SQL}`)
        .all({ cutoff: Date.now() - threshold, limit: 256 })
        .map(row => String(row.detail || ''))
        .join('\n');
      assert.match(plan, /SEARCH (?:recent_part|candidate_part) USING INDEX part_session_idx/);
      assert.doesNotMatch(
        plan,
        /SCAN (?:recent_part|candidate_part)/,
        'active-session discovery must not scan all OpenCode parts',
      );
    } finally {
      planDb.close();
    }

    const sessions = adapter.getActiveSessions(threshold);
    const parent = sessions.find((session) => session.sessionId === 'opencode-ses_parent');
    const child = sessions.find((session) => session.sessionId === 'opencode-ses_child');
    const firstPerf = adapter.getPerfStats();
    const cachedSessions = adapter.getActiveSessions(threshold);
    const warmPerf = adapter.getPerfStats();
    assert.deepEqual(cachedSessions, sessions);
    assert.ok(warmPerf.activeSessionCacheHits > firstPerf.activeSessionCacheHits);

    assert.ok(parent);
    assert.equal(parent.provider, 'opencode');
    assert.equal(parent.model, 'deepseek/deepseek-v4-pro');
    assert.equal(parent.agentName, 'Fixture parent');
    assert.equal(parent.agentType, 'main');
    assert.equal(parent.project, '/tmp/claude-ville');
    assert.equal(parent.lastTool, 'Bash');
    assert.equal(parent.lastToolInput, 'Commit fixture');
    assert.equal(parent.lastMessage, 'Done.');
    assert.equal(parent.tokenUsage.input, 100);
    assert.equal(parent.tokenUsage.output, 20);
    assert.equal(parent.tokenUsage.cacheRead, 400);
    assert.equal(parent.tokenUsage.contextWindow, 520);
    assert.equal(parent.tokenUsage.contextWindowMax, 1000000);
    assert.equal(parent.cost.availability, 'observed');
    assert.equal(parent.gitEvents.length, 1);
    assert.equal(parent.gitEvents[0].type, 'commit');
    assert.equal(parent.gitEvents[0].success, true);
    assert.ok(parent.lastResults[0].location);

    assert.ok(child);
    assert.equal(child.agentName, 'Fixture child');
    assert.equal(child.agentType, 'sub-agent');
    assert.equal(child.parentSessionId, 'opencode-ses_parent');
    assert.equal(child.model, 'deepseek/deepseek-v4-flash');
    assert.equal(child.lastTool, 'TodoWrite');
    assert.equal(child.tokenUsage.contextWindowMax, 1000000);

    const flash = sessions.find((session) => session.sessionId === 'opencode-ses_flash');
    assert.ok(flash);
    assert.equal(flash.model, 'deepseek/deepseek-flash');
    assert.equal(flash.tokenUsage.contextWindowMax, 1000000);

    const detail = adapter.getSessionDetail('opencode-ses_parent', '/tmp/claude-ville');
    assert.equal(detail.provider, 'opencode');
    assert.equal(detail.sessionId, 'opencode-ses_parent');
    assert.equal(detail.agentName, 'Fixture parent');
    assert.equal(detail.toolHistory.length, 1);
    assert.equal(detail.toolHistory[0].tool, 'Bash');
    assert.equal(detail.messages.at(-1).text, 'Done.');
    assert.equal(detail.tokenUsage.reportedCost, 0.01);

    const registryDetail = getSessionDetailByProvider('opencode', 'opencode-ses_parent', '/tmp/claude-ville', { force: true });
    assert.equal(registryDetail.provider, 'opencode');
    assert.equal(registryDetail.sessionId, 'opencode-ses_parent');

    fs.writeFileSync(fixture.dbPath, 'not a SQLite database');
    assert.deepEqual(adapter.getActiveSessions(threshold), []);
    assert.deepEqual(adapter.getSessionDetail('opencode-ses_parent', '/tmp/claude-ville').messages, []);
    assert.equal(fs.readFileSync(fixture.dbPath, 'utf8'), 'not a SQLite database');

    fs.unlinkSync(fixture.dbPath);
    assert.equal(adapter.isAvailable(), false);
    assert.deepEqual(adapter.getActiveSessions(threshold), []);
    assert.deepEqual(adapter.getSessionDetail('opencode-ses_parent', '/tmp/claude-ville').messages, []);
    assert.equal(fs.existsSync(fixture.dbPath), false);
    adapter.invalidateCaches();
  });
}

if (require.main === module) run();

module.exports = { name: 'opencode', run };
