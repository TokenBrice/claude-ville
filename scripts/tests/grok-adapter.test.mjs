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
  db.exec(`UPDATE orchestration_v2_projection_threads SET payload_json=json_set(payload_json,'$.titleRenamed',json('true'))
    WHERE thread_id='thread-delegate'`);
  db.close();
  clearT3Cache();

  const view = id => {
    const grok = session(id, { agent_name: 'grok-build-plan' });
    const { parentSessionId, agentType, subagentKind, agentName, userNamed } = grok.row();
    assert.equal(userNamed, id === 'delegate');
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

test('Grok pairs a failed push with input streamed after an empty tool call', () => {
  const grok = session('streamed-push');
  grok.write('tool_call', { title: 'run_terminal_command', toolCallId: 'push', rawInput: {} });
  grok.write('tool_call_update', { toolCallId: 'push', rawInput: { command: 'git push origin main' } });
  grok.write('tool_call_update', { toolCallId: 'push', rawInput: {}, status: 'failed', rawOutput: { exit_code: 7 } });
  const row = grok.row();
  assert.equal(row.lastResults[0].detail, 'git push origin main');
  assert.deepEqual(row.gitEvents.map(event => [event.type, event.success, event.exitCode]), [['push', false, 7]]);
});

test('Grok assembles speech, pairs recorded command exits and probes streams once on warm scans', t => {
  const grok = session('outcomes', { custom_title: 'Builder' });
  grok.write('tool_call', { title: 'run_terminal_command', toolCallId: 'push', rawInput: { command: 'git push origin main' } });
  grok.write('tool_call_update', { toolCallId: 'push', status: 'failed', rawOutput: { exit_code: 7, stderr: 'failed' } });
  grok.write('tool_call', { title: 'read_file', toolCallId: 'other' });
  grok.write('tool_call_update', { toolCallId: 'other', status: 'completed', rawOutput: {} });
  for (const text of ['Push', ' failed', '.']) grok.write('agent_message_chunk', { content: { type: 'text', text } });
  const row = grok.row();
  assert.equal(row.lastMessage, 'Push failed.');
  assert.equal(row.dialogue.text, row.lastMessage);
  assert.equal(row.userNamed, true);
  assert.equal(row.agentName, 'Builder');
  assert.deepEqual(row.lastResults.map(result => [result.exitCode, result.durationMs]), [[7, 1000]]);
  assert.equal(row.gitEvents[0].success, false);
  assert.equal(row.gitEvents[0].exitCode, 7);
  const warm = session('warm');
  warm.write('agent_message_chunk', { content: { type: 'text', text: 'Done.' } });
  warm.row();
  const spy = t.mock.method(fs, 'statSync');
  warm.row();
  const probes = spy.mock.calls.filter(call => String(call.arguments[0]).includes(path.sep + 'warm' + path.sep));
  assert.equal(probes.length, 4);
  assert.match(row.lastResults[0].location, /^[0-9a-f]{8}$/);
  assert.equal(adapter.getSessionDetail('grok-outcomes').agentName, 'Builder');
});

test('Grok prioritizes blocked questions, ignores stale turn_ended events, omits active_sessions watch, and does not count summary cache hits as opens', () => {
  const grok = session('stale-event', { custom_title: 'Renamed Grok' });
  const dir = path.join(home, '.grok', 'sessions', '%2Fsrv%2Fapp', 'stale-event');
  // Older turn_ended in events.jsonl must not override a newer turn/question in updates.jsonl.
  fs.writeFileSync(path.join(dir, 'events.jsonl'), `${JSON.stringify({
    type: 'turn_ended',
    ts: (seconds - 20) * 1000,
    outcome: 'error',
  })}\n`);
  grok.write('user_message_chunk', { content: { type: 'text', text: 'Next turn' } });
  grok.write('tool_call', { toolCallId: 'q1', title: 'ask_user_question' });
  grok.write('tool_call', { toolCallId: 't1', title: 'run_terminal_command' });

  const row = grok.row();
  assert.equal(row.turnState, 'tool_pending');
  assert.equal(row.pendingTool, 'ask_user_question');
  assert.equal(row.waitReason, 'question');
  assert.equal(row.apiError, null);
  assert.equal(grok.detail().agentName, 'Renamed Grok');

  // Warm pass must not count cached summaries as newly opened files.
  adapter.getActiveSessions(120_000);
  const before = adapter.getPerfStats().filesOpened;
  adapter.getActiveSessions(120_000);
  assert.equal(adapter.getPerfStats().filesOpened, before);
  assert.ok(!adapter.getWatchPaths().some(w => String(w.path).endsWith('active_sessions.json')));
});

test('Grok prefers task titles over generic CLI profile agent_name and falls back when absent', () => {
  const withGenerated = session('title-generated', {
    agent_name: 'grok-build-plan',
    generated_title: 'Refactor adapter naming',
    session_summary: 'Fallback summary',
  });
  const generatedRow = withGenerated.row();
  assert.equal(generatedRow.agentName, 'Refactor adapter naming');
  assert.equal(generatedRow.userNamed, false);
  assert.equal(withGenerated.detail().agentName, 'Refactor adapter naming');

  const withSummary = session('title-summary', {
    agent_name: 'grok-build-plan',
    generated_title: '   ',
    session_summary: 'Investigate SQLite cache',
  });
  const summaryRow = withSummary.row();
  assert.equal(summaryRow.agentName, 'Investigate SQLite cache');
  assert.equal(summaryRow.userNamed, false);
  assert.equal(withSummary.detail().agentName, 'Investigate SQLite cache');

  const withCustom = session('title-custom', {
    agent_name: 'grok-build-plan',
    generated_title: 'Auto title',
    custom_title: 'Operator title',
  });
  const customRow = withCustom.row();
  assert.equal(customRow.agentName, 'Operator title');
  assert.equal(customRow.userNamed, true);
  assert.equal(withCustom.detail().agentName, 'Operator title');

  const profileFallback = session('title-fallback', {
    agent_name: 'grok-build-plan',
  });
  const fallbackRow = profileFallback.row();
  assert.equal(fallbackRow.agentName, 'grok-build-plan');
  assert.equal(fallbackRow.userNamed, false);
  assert.equal(profileFallback.detail().agentName, 'grok-build-plan');

  const unnamed = session('title-none', {
    generated_title: '',
    agent_name: '  ',
  });
  assert.equal(unnamed.row().agentName, null);
  assert.equal(unnamed.detail().agentName, null);
});

for (const field of ['generated_title', 'session_summary']) {
  test(`Grok compacts multiline ${field} in discovery and detail`, () => {
    const grok = session(`multiline-${field}`, { [field]: '  Review\n\n  cache\t invalidation  ' });
    assert.equal(grok.row().agentName, 'Review cache invalidation');
    assert.equal(grok.detail().agentName, 'Review cache invalidation');
  });

  test(`Grok limits oversized ${field} to 80 characters in discovery and detail`, () => {
    const grok = session(`oversized-${field}`, { [field]: 'A'.repeat(120 * 1024) });
    const expected = `${'A'.repeat(77)}...`;
    assert.equal(grok.row().agentName, expected);
    assert.equal(grok.detail().agentName, expected);
  });
}
