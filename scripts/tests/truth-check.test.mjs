import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { compareSession } from '../adapters/truth-check.mjs';

const { makeTempDir } = createRequire(import.meta.url)('./support/tmp.cjs');
const SCRIPT = fileURLToPath(new URL('../adapters/truth-check.mjs', import.meta.url));
const LEAD = '11111111-2222-4333-8444-555555555555';
const CREW = 'a0123456789abcdef';
const CODEX = '01a00000-1111-7222-8333-444444444444';
const GLM = '99999999-8888-4777-8666-555555555555';
const PRIVATE = 'private words nobody may print';
const at = new Date(Date.now() - 5 * 60_000);
const time = at.toISOString();

function writeLog(file, records) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, records.map(record => `${JSON.stringify({ timestamp: time, ...record })}\n`).join(''));
  fs.utimesSync(file, at, at);
}

function claudeRecords({ outputField = 'output_tokens', extra = [] } = {}) {
  return [
    { type: 'user', cwd: '/tmp/secret-project', message: { role: 'user', content: PRIVATE } },
    ...extra,
    {
      type: 'assistant',
      message: {
        id: 'msg_1', role: 'assistant', model: 'claude-opus-5-5', stop_reason: 'end_turn', content: [{ type: 'text', text: PRIVATE }],
        usage: { input_tokens: 100, [outputField]: 50, cache_read_input_tokens: 1000, cache_creation_input_tokens: 10 },
      },
    },
  ];
}

function makeHome(t, { claude } = {}) {
  const home = makeTempDir('truth-check-');
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const project = path.join(home, '.claude', 'projects', '-tmp-secret-project');
  writeLog(path.join(project, `${LEAD}.jsonl`), claudeRecords(claude));
  writeLog(path.join(project, LEAD, 'subagents', `agent-${CREW}.jsonl`), claudeRecords(claude).map(record => ({ ...record, isSidechain: true })));
  writeLog(path.join(home, '.codex', 'sessions', '2026', '12', '24', `rollout-2026-12-24T10-00-00-${CODEX}.jsonl`), [
    { type: 'session_meta', payload: { id: CODEX, cwd: '/tmp/secret-project', source: 'cli' } },
    { type: 'turn_context', payload: { model: 'gpt-6.2-sol', cwd: '/tmp/secret-project' } },
    { type: 'event_msg', payload: { type: 'task_started' } },
    { type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: PRIVATE }] } },
    { type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 900, cached_input_tokens: 400, output_tokens: 70 } } } },
    { type: 'event_msg', payload: { type: 'task_complete' } },
  ]);
  return home;
}

function makeHarness(home, { providerColumn = 'provider_instance_id' } = {}) {
  const file = path.join(home, '.local', 'share', 'hobotnica', 'userdata', 'statev2.sqlite');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  const table = (name, columns) => db.exec(`CREATE TABLE ${name} (${columns})`);
  table('orchestration_v2_projection_threads', `thread_id, project_id, title, ${providerColumn}, created_at, updated_at, archived_at, deleted_at, payload_json`);
  table('orchestration_v2_projection_runs', 'run_id, thread_id, ordinal, provider, provider_thread_id, status, requested_at, completed_at, payload_json');
  table('orchestration_v2_projection_run_attempts', 'thread_id, run_id, attempt_ordinal, provider, payload_json');
  table('orchestration_v2_projection_provider_threads', 'provider_thread_id, thread_id, provider, driver, status, updated_at, payload_json');
  table('orchestration_v2_projection_provider_turns', 'thread_id, ordinal, payload_json');
  table('orchestration_v2_projection_turn_items', 'thread_id, run_id, ordinal, type, status, updated_at, payload_json');
  table('orchestration_v2_projection_messages', 'thread_id, role, created_at, updated_at, payload_json');
  table('projection_projects', 'project_id, workspace_root');
  const add = (name, values) => db.prepare(`INSERT INTO ${name} VALUES (${values.map(() => '?').join(', ')})`)
    .run(...values.map(value => (value && typeof value === 'object' ? JSON.stringify(value) : value)));
  const selection = { modelSelection: { model: 'glm-5.4' } };
  add('projection_projects', ['p1', '/tmp/secret-project']);
  add('orchestration_v2_projection_threads', ['t1', 'p1', PRIVATE, 'glm-acp', time, time, null, null, { ...selection, lineage: {}, activeProviderThreadId: 'pt1' }]);
  add('orchestration_v2_projection_runs', ['r1', 't1', 1, 'glm-acp', 'pt1', 'failed', time, time, selection]);
  add('orchestration_v2_projection_run_attempts', ['t1', 'r1', 1, 'glm-acp', { nativeThreadId: GLM }]);
  add('orchestration_v2_projection_provider_threads', ['pt1', 't1', 'glm-acp', 'acpRegistry', 'idle', time, {}]);
  add('orchestration_v2_projection_provider_turns', ['t1', 1, { turnTokenUsage: { inputTokens: 500, cachedInputTokens: 200, outputTokens: 30 } }]);
  db.close();
}

function run(home) {
  const env = { ...process.env, HOME: home, USERPROFILE: home };
  delete env.HOBOTNICA_HOME;
  const { status, stdout, stderr } = spawnSync(process.execPath, [SCRIPT], { env, encoding: 'utf8' });
  for (const secret of [PRIVATE, 'secret-project', LEAD, CREW, CODEX, GLM, home]) {
    assert.equal((stdout + stderr).includes(secret), false, `printed ${secret === home ? 'the home path' : secret}`);
  }
  return { status, output: stdout + stderr };
}

test('adapters that agree with the logs pass, and nothing private is printed', (t) => {
  const home = makeHome(t);
  makeHarness(home);
  const { status, output } = run(home);
  assert.equal(status, 0, output);
  assert.match(output, /T3 Code: no database, nothing to compare/);
  assert.match(output, /Claude: 2 sessions compared.*\n {2}agree {4}session 2\/2 {2}tokens 2\/2 {2}cost 2\/2 {2}turn 2\/2 {2}parent 1\/1/);
  assert.match(output, /Codex: 1 sessions compared.*\n {2}agree {4}session 1\/1 {2}tokens 1\/1 {2}cost 1\/1 {2}turn 1\/1/);
  assert.match(output, /Hobotnica \(GLM\): 1 sessions compared.*\n {2}agree {4}session 1\/1 {2}tokens 1\/1 {2}cost 1\/1 {2}turn 1\/1/);
  assert.match(output, /No disagreement/);
});

test('a home without logs passes with a note for each provider', (t) => {
  const home = makeTempDir('truth-check-empty-');
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const { status, output } = run(home);
  assert.equal(status, 0, output);
  assert.equal(output.match(/nothing to compare/g).length, 4);
});

test('a new record type is listed, a renamed field or column fails', (t) => {
  const listed = run(makeHome(t, { claude: { extra: [{ type: 'brand-new' }, { type: PRIVATE }] } }));
  assert.equal(listed.status, 0, listed.output);
  assert.match(listed.output, /unknown record types: .*brand-new \(2\)/);
  assert.match(listed.output, /\(unprintable\) \(2\)/);

  const renamed = run(makeHome(t, { claude: { outputField: 'written_tokens' } }));
  assert.equal(renamed.status, 1, renamed.output);
  assert.match(renamed.output, /MISSING {2}field usage\.output_tokens/);

  const home = makeHome(t);
  makeHarness(home, { providerColumn: 'agent_kind' });
  const dropped = run(home);
  assert.equal(dropped.status, 1, dropped.output);
  assert.match(dropped.output, /MISSING {2}column orchestration_v2_projection_threads\.default_provider\|provider_instance_id/);
});

test('each fact is compared on its own', () => {
  const truth = { id: LEAD, tokens: { input: 10, output: 5 }, cost: 2, ended: true, failed: false, parent: LEAD };
  const session = { tokenUsage: { totalInput: 10, output: 5 }, cost: { usd: 2.01 }, turnState: 'awaiting_input', parentSessionId: `codex-2026-12-24T10-00-00-${LEAD}` };
  const fields = changes => compareSession(truth, { ...session, ...changes }).map(item => item.field);
  assert.deepEqual(fields({}), []);
  assert.deepEqual(fields({ tokenUsage: { input: 10, output: 0 } }), ['tokens.output']);
  assert.deepEqual(fields({ cost: { usd: 1 } }), ['cost']);
  assert.deepEqual(fields({ turnState: 'working' }), ['turn']);
  assert.deepEqual(fields({ apiError: { status: 500 } }), ['turn.failed']);
  assert.deepEqual(fields({ parentSessionId: null }), ['parent']);
  // The process registry and a subagent's launcher know of an end the transcript never states.
  assert.deepEqual(fields({ turnState: 'working', signalSource: 'registry' }), []);
  const open = { ...truth, ended: false };
  assert.deepEqual(compareSession(open, session).map(item => item.field), ['turn']);
  assert.deepEqual(compareSession({ ...open, subagent: true }, session).map(item => item.field), []);
  assert.deepEqual(compareSession(truth, undefined).map(item => item.field), ['session']);
});
