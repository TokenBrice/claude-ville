import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import test from 'node:test';
import { makeTempDir } from './support/tmp.mjs';
import './support/adapter-fixture-env.cjs';

const require = createRequire(import.meta.url);
const t3code = require('../../claudeville/adapters/t3code.js');

let nodeSqlite = null;
try {
  nodeSqlite = require('node:sqlite');
} catch {
  // node:sqlite unavailable
}

export function createFullT3Db(dbPath) {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new nodeSqlite.DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE projection_projects (
      project_id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      workspace_root TEXT NOT NULL
    );
    CREATE TABLE orchestration_v2_projection_threads (
      thread_id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      title TEXT NOT NULL,
      default_provider TEXT NOT NULL,
      runtime_mode TEXT NOT NULL DEFAULT 'full-access',
      interaction_mode TEXT NOT NULL DEFAULT 'default',
      active_provider_thread_id TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      archived_at TEXT,
      deleted_at TEXT,
      payload_json TEXT NOT NULL
    );
    CREATE TABLE orchestration_v2_projection_runs (
      run_id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      ordinal INTEGER NOT NULL,
      provider TEXT NOT NULL,
      provider_thread_id TEXT,
      status TEXT NOT NULL,
      requested_at TEXT NOT NULL,
      completed_at TEXT,
      payload_json TEXT NOT NULL
    );
    CREATE TABLE orchestration_v2_projection_run_attempts (
      attempt_id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      run_id TEXT NOT NULL,
      attempt_ordinal INTEGER NOT NULL,
      root_node_id TEXT NOT NULL DEFAULT 'node-1',
      provider TEXT NOT NULL,
      provider_thread_id TEXT NOT NULL DEFAULT 'pt-1',
      provider_turn_id TEXT,
      status TEXT NOT NULL DEFAULT 'completed',
      payload_json TEXT NOT NULL
    );
    CREATE TABLE orchestration_v2_projection_provider_threads (
      provider_thread_id TEXT PRIMARY KEY,
      thread_id TEXT,
      provider TEXT NOT NULL,
      status TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      driver TEXT
    );
    CREATE TABLE orchestration_v2_projection_provider_turns (
      provider_turn_id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      provider_thread_id TEXT NOT NULL,
      node_id TEXT NOT NULL DEFAULT 'node-1',
      run_attempt_id TEXT,
      ordinal INTEGER NOT NULL,
      status TEXT NOT NULL,
      started_at TEXT,
      completed_at TEXT,
      payload_json TEXT NOT NULL
    );
    CREATE TABLE orchestration_v2_projection_turn_items (
      turn_item_id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      run_id TEXT,
      node_id TEXT,
      provider_thread_id TEXT,
      provider_turn_id TEXT,
      parent_item_id TEXT,
      ordinal INTEGER NOT NULL,
      type TEXT NOT NULL,
      status TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      payload_json TEXT NOT NULL
    );
    CREATE TABLE orchestration_v2_projection_messages (
      message_id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      run_id TEXT,
      node_id TEXT,
      role TEXT NOT NULL,
      streaming INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      payload_json TEXT NOT NULL
    );
  `);
  return db;
}

export function withTempHome(prefix, fn) {
  const tmp = makeTempDir(prefix);
  const savedHome = process.env.HOME;
  const savedRoot = process.env.CLAUDEVILLE_ANTIGRAVITY_DIR;
  const savedGlmAcp = process.env.CLAUDEVILLE_GLM_ACP_SESSION_DIR;
  const savedHobotnicaHome = process.env.HOBOTNICA_HOME;
  try {
    process.env.HOME = tmp;
    delete process.env.CLAUDEVILLE_ANTIGRAVITY_DIR;
    delete process.env.CLAUDEVILLE_GLM_ACP_SESSION_DIR;
    delete process.env.HOBOTNICA_HOME;
    t3code.clearT3Cache();
    return fn(tmp);
  } finally {
    if (savedHome === undefined) delete process.env.HOME;
    else process.env.HOME = savedHome;
    if (savedRoot !== undefined) process.env.CLAUDEVILLE_ANTIGRAVITY_DIR = savedRoot;
    if (savedGlmAcp !== undefined) process.env.CLAUDEVILLE_GLM_ACP_SESSION_DIR = savedGlmAcp;
    if (savedHobotnicaHome === undefined) delete process.env.HOBOTNICA_HOME;
    else process.env.HOBOTNICA_HOME = savedHobotnicaHome;
    t3code.clearT3Cache();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

// The adapter suite imports the same database fixture without registering this benchmark.
if (process.argv[1] === fileURLToPath(import.meta.url)) test('[P1 #2] GLM T3 discovery skips archived history in SQL, materializes zero archived items, and completes under 50 ms', {
  skip: !nodeSqlite?.DatabaseSync && 'node:sqlite unavailable',
}, () => {
  withTempHome('cv-v069-glm-perf-', (tmp) => {
    const dbPath = path.join(tmp, '.t3', 'userdata', 'statev2.sqlite');
    const now = Date.parse('2026-11-26T22:00:00Z');
    const iso = (msAgo) => new Date(now - msAgo).toISOString();
    const db = createFullT3Db(dbPath);

    // Seed an archived GLM thread with 5,000 turn_items, 200 messages, and 50 provider_turns.
    const archivedNative = '99999999-1111-4111-8111-111111111111';
    db.prepare(`INSERT INTO orchestration_v2_projection_threads
      (thread_id, project_id, title, default_provider, active_provider_thread_id, created_at, updated_at, archived_at, payload_json)
      VALUES ('th-glm-archived-huge', 'proj-1', 'Huge Archived GLM', 'acpRegistry_glm_agent', 'pt-arch', ?, ?, ?, ?)`).run(
      iso(86_400_000), iso(7_200_000), iso(3_600_000),
      JSON.stringify({ modelSelection: { model: 'glm-5.4' } }),
    );
    db.prepare(`INSERT INTO orchestration_v2_projection_provider_threads
      (provider_thread_id, thread_id, provider, status, updated_at, payload_json, driver)
      VALUES ('pt-arch', 'th-glm-archived-huge', 'acpRegistry_glm_agent', 'active', ?, ?, 'acpRegistry')`).run(
      iso(7_200_000),
      JSON.stringify({ nativeThreadRef: { nativeId: archivedNative } }),
    );
    db.prepare(`INSERT INTO orchestration_v2_projection_runs
      (run_id, thread_id, ordinal, provider, provider_thread_id, status, requested_at, completed_at, payload_json)
      VALUES ('run-arch', 'th-glm-archived-huge', 1, 'acpRegistry_glm_agent', 'pt-arch', 'completed', ?, ?, ?)`).run(
      iso(86_400_000), iso(7_200_000), JSON.stringify({ startedAt: iso(86_400_000) }),
    );

    db.exec('BEGIN');
    const insItem = db.prepare(`INSERT INTO orchestration_v2_projection_turn_items
      (turn_item_id, thread_id, run_id, ordinal, type, status, updated_at, payload_json)
      VALUES (?, 'th-glm-archived-huge', 'run-arch', ?, 'command_execution', 'completed', ?, ?)`);
    const archivedPayload = JSON.stringify({ type: 'command_execution', input: 'echo __ARCHIVED_SENTINEL__', output: 'x'.repeat(256), exitCode: 0 });
    for (let i = 1; i <= 5000; i++) {
      insItem.run(`arch-it-${i}`, i, iso(7_200_000 - i), archivedPayload);
    }
    const insMsg = db.prepare(`INSERT INTO orchestration_v2_projection_messages
      (message_id, thread_id, run_id, role, created_at, updated_at, payload_json)
      VALUES (?, 'th-glm-archived-huge', 'run-arch', 'assistant', ?, ?, ?)`);
    for (let i = 1; i <= 200; i++) {
      insMsg.run(`arch-msg-${i}`, iso(7_200_000 - i), iso(7_200_000 - i), JSON.stringify({ role: 'assistant', text: `__ARCHIVED_SENTINEL__ msg ${i}` }));
    }
    const insTurn = db.prepare(`INSERT INTO orchestration_v2_projection_provider_turns
      (provider_turn_id, thread_id, provider_thread_id, ordinal, status, started_at, completed_at, payload_json)
      VALUES (?, 'th-glm-archived-huge', 'pt-arch', ?, 'completed', ?, ?, ?)`);
    for (let i = 1; i <= 50; i++) {
      insTurn.run(`arch-turn-${i}`, i, iso(7_200_000 - i * 1000), iso(7_200_000 - i * 1000), JSON.stringify({
        marker: '__ARCHIVED_SENTINEL__',
        turnTokenUsage: { inputTokens: 10_000, cachedInputTokens: 5_000, outputTokens: 500 },
      }));
    }

    // Seed 1 active GLM thread with 3 items.
    const activeNative = '88888888-2222-4222-8222-222222222222';
    db.prepare(`INSERT INTO orchestration_v2_projection_threads
      (thread_id, project_id, title, default_provider, active_provider_thread_id, created_at, updated_at, payload_json)
      VALUES ('th-glm-live', 'proj-1', 'Live GLM', 'acpRegistry_glm_agent', 'pt-live', ?, ?, ?)`).run(
      iso(30_000), iso(2_000),
      JSON.stringify({ modelSelection: { model: 'glm-5.4' } }),
    );
    db.prepare(`INSERT INTO orchestration_v2_projection_provider_threads
      (provider_thread_id, thread_id, provider, status, updated_at, payload_json, driver)
      VALUES ('pt-live', 'th-glm-live', 'acpRegistry_glm_agent', 'active', ?, ?, 'acpRegistry')`).run(
      iso(2_000),
      JSON.stringify({ nativeThreadRef: { nativeId: activeNative } }),
    );
    db.prepare(`INSERT INTO orchestration_v2_projection_runs
      (run_id, thread_id, ordinal, provider, provider_thread_id, status, requested_at, payload_json)
      VALUES ('run-live', 'th-glm-live', 1, 'acpRegistry_glm_agent', 'pt-live', 'running', ?, ?)`).run(
      iso(30_000), JSON.stringify({ startedAt: iso(29_000) }),
    );
    const insLiveItem = db.prepare(`INSERT INTO orchestration_v2_projection_turn_items
      (turn_item_id, thread_id, run_id, ordinal, type, status, updated_at, payload_json)
      VALUES (?, 'th-glm-live', 'run-live', ?, 'command_execution', 'completed', ?, ?)`);
    for (let i = 1; i <= 3; i++) {
      insLiveItem.run(`live-it-${i}`, i, iso(5_000 - i * 1000), JSON.stringify({ type: 'command_execution', input: `step ${i}`, exitCode: 0 }));
    }
    db.exec('COMMIT');
    db.close();

    // Cold discovery with 5,000 archived items must ignore archived history,
    // materialize zero archived payloads in JS, and finish < 50 ms.
    t3code.clearT3Cache();
    const origJsonParse = JSON.parse;
    let archivedPayloadsParsed = 0;
    JSON.parse = function patchedParse(text, ...rest) {
      if (typeof text === 'string' && text.includes('__ARCHIVED_SENTINEL__')) archivedPayloadsParsed++;
      return origJsonParse.call(this, text, ...rest);
    };
    let sessions;
    let elapsedMs;
    try {
      const start = performance.now();
      sessions = t3code.readT3AcpGlmSessions(2 * 60_000, { now });
      elapsedMs = performance.now() - start;
    } finally {
      JSON.parse = origJsonParse;
    }

    assert.equal(archivedPayloadsParsed, 0, 'zero archived items/messages/turns may be materialized during discovery');
    assert.equal(sessions.length, 1, 'archived GLM thread must not be returned');
    assert.equal(sessions[0].sessionId, `zai-${activeNative}`);
    assert.equal(sessions[0].lastToolInput, 'step 3');
    if (process.env.CI || process.env.CLAUDEVILLE_STRICT_TIMING) assert.ok(elapsedMs < 50, `Expected cold GLM discovery with 5k archived items < 50 ms, took ${elapsedMs.toFixed(1)} ms`);

    // Explicit detail lookup still resolves archived threads with bounded history.
    const detail = t3code.readT3AcpGlmSessionDetail(archivedNative);
    assert.ok(detail, 'explicit detail lookup still reads archived GLM thread');
    assert.equal(detail.toolHistory.length, 120);
    assert.equal(detail.messages.length, 50);
  });
});
