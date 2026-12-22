import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { makeTempDir } from './support/tmp.mjs';
import './support/adapter-fixture-env.cjs';

// The adapter resolves its data folder once, when it is loaded.
const home = makeTempDir('cv-grok-');
process.env.HOME = process.env.USERPROFILE = home;
test.after(() => fs.rmSync(home, { recursive: true, force: true }));

const require = createRequire(import.meta.url);
const { GrokAdapter } = require('../../claudeville/adapters/grok');
const { clearT3Cache } = require('../../claudeville/adapters/t3code');
const adapter = new GrokAdapter();
const seconds = Math.floor(Date.now() / 1000) - 60;

function session(id, summary = {}) {
  const dir = path.join(home, '.grok', 'sessions', '%2Fsrv%2Fapp', id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'summary.json'), JSON.stringify({ info: { id, cwd: '/srv/app' }, updated_at: new Date().toISOString(), ...summary }));
  let at = seconds;
  return {
    write: (sessionUpdate, update = {}) => fs.appendFileSync(path.join(dir, 'updates.jsonl'),
      `${JSON.stringify({ timestamp: at++, method: '_x.ai/session/update', params: { update: { sessionUpdate, ...update } } })}\n`),
    row: () => adapter.getActiveSessions(120_000).find(row => row.agentId === id),
    detail: () => adapter.getSessionDetail(`grok-${id}`),
  };
}

test('turn_completed ends the turn until the next prompt', () => {
  const grok = session('turns');
  const say = text => grok.write('agent_message_chunk', { content: { type: 'text', text } });
  grok.write('user_message_chunk', { content: { type: 'text', text: 'go' } });
  say('Looking.');
  grok.write('tool_call', { toolCallId: 'a', title: 'read_file' });
  assert.equal(grok.row().turnState, 'tool_pending');
  assert.equal(grok.detail().finalMessage, null);

  // The call never got its own completion: the end of the turn closes it.
  say('Done.\n\n- one\n- two');
  grok.write('turn_completed', { stop_reason: 'end_turn' });
  grok.write('hook_execution');
  const ended = grok.row();
  assert.equal(ended.turnState, 'awaiting_input');
  assert.equal(ended.pendingTool, null);
  assert.equal(ended.awaitingSince, (seconds + 4) * 1000);
  assert.equal('finalMessage' in ended, false);
  assert.deepEqual(grok.detail().finalMessage, { text: 'Done.\n\n- one\n- two', truncated: false });

  grok.write('user_message_chunk', { content: { type: 'text', text: 'more' } });
  assert.equal(grok.row().turnState, 'working');
  say('Still going.');
  assert.equal(grok.row().turnState, 'working');
  assert.equal(grok.detail().finalMessage.text, 'Done.\n\n- one\n- two');
});

test('a run Hobotnica started belongs to its lead, though its own files name no parent', () => {
  const file = path.join(home, '.local', 'share', 'hobotnica', 'userdata', 'statev2.sqlite');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec(`
    CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT PRIMARY KEY, title TEXT NOT NULL, payload_json TEXT NOT NULL);
    CREATE TABLE orchestration_v2_projection_run_attempts (attempt_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, provider TEXT NOT NULL, payload_json TEXT NOT NULL);
  `);
  const add = (id, provider, title, lineage = null) => {
    db.prepare('INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, ?)').run(`thread-${id}`, title, JSON.stringify({ lineage }));
    db.prepare('INSERT INTO orchestration_v2_projection_run_attempts VALUES (?, ?, ?, ?)').run(`attempt-${id}`, `thread-${id}`, provider, JSON.stringify({ nativeThreadId: id }));
  };
  add('lead', 'antigravity', 'Lead');
  add('delegate', 'grok', 'Review the diff', { parentThreadId: 'thread-lead', relationshipToParent: 'subagent' });
  add('own', 'grok', 'My own thread');
  db.close();
  clearT3Cache();

  const view = id => {
    const grok = session(id, { agent_name: 'grok-build-plan' });
    const { parentSessionId, agentType, subagentKind, agentName } = grok.row();
    return { parentSessionId, agentType, subagentKind, agentName, resume: grok.detail().resumeCommand };
  };
  assert.deepEqual(view('delegate'), {
    parentSessionId: 'antigravity-lead', agentType: 'sub-agent', subagentKind: 'delegate', agentName: 'Review the diff', resume: null,
  });
  assert.deepEqual(view('own'), {
    parentSessionId: null, agentType: 'main', subagentKind: undefined, agentName: 'grok-build-plan', resume: "cd '/srv/app' && grok --resume own",
  });
});

test('only a main session offers a resume command', () => {
  assert.equal(session('main').detail().resumeCommand, "cd '/srv/app' && grok --resume main");
  assert.equal(session('child', { session_kind: 'subagent' }).detail().resumeCommand, null);
});
