import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { compareSession, priceOf, readLocalUsage, createClaudeFold, createCodexFold, createDrift } from '../adapters/truth-check.mjs';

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
  assert.match(output, /Claude: 2 sessions compared.*\n {2}agree {4}session 2\/2 {2}tokens 2\/2 {2}cost 2\/2 {2}turn 2\/2 {2}project 2\/2 {2}parent 1\/1/);
  assert.match(output, /Codex: 1 sessions compared.*\n {2}agree {4}session 1\/1 {2}tokens 1\/1 {2}cost 1\/1 {2}turn 1\/1/);
  assert.match(output, /Hobotnica \(GLM\): 1 sessions compared.*\n {2}agree {4}session 1\/1 {2}tokens 1\/1 {2}cost 1\/1 {2}turn 1\/1/);
  assert.match(output, /No disagreement/);
});

test('a home without logs passes with a note for each provider', (t) => {
  const home = makeTempDir('truth-check-empty-');
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const { status, output } = run(home);
  assert.equal(status, 0, output);
  assert.equal(output.match(/nothing to compare/g).length, 12);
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

test('local counters separate Gemini thinking and cache reads and price reasoning exactly once', async t => {
  const home = makeHome(t);
  const file = path.join(home, '.gemini/tmp/project/chats/session-example.jsonl');
  writeLog(file, [
    { sessionId: 'example' },
    { id: '1', type: 'gemini', model: 'gemini-2.5-pro', tokens: { input: 500, cached: 100, output: 30, thoughts: 20 } },
    { id: '2', type: 'gemini', tokens: { input: 700, output: 200 } },
    { $rewindTo: '2' },
  ]);
  const tokens = await readLocalUsage('gemini', file);
  assert.deepEqual(tokens, { input: 400, output: 30, cacheRead: 100, cacheCreate: 0, reasoningTokens: 20 });
  const normal = priceOf('gemini', 'gemini-2.5-pro', tokens);
  const included = priceOf('gemini', 'gemini-2.5-pro', { ...tokens, reasoningInOutput: true });
  assert.ok(Math.abs(normal - included - 20 * 10 / 1e6) < 1e-10);
  const { status, output } = run(home);
  assert.equal(status, 0, output);
  assert.match(output, /Gemini CLI: 1 sessions compared.*\n.*tokens 1\/1.*cost 1\/1/);
});

test('other installed clients read their own local wire formats', async t => {
  const home = makeHome(t);
  for (const [provider, record] of [
    ['omp', { type: 'message', message: { usage: { input: 7, output: 5, cacheRead: 3, cacheWrite: 1 } } }],
    ['kimi', { type: 'usage.record', usage: { inputOther: 7, output: 5, inputCacheRead: 3, inputCacheCreation: 1 } }],
    ['kimi', { message: { type: 'StatusUpdate', payload: { token_usage: { input_other: 7, output: 5, input_cache_read: 3, input_cache_creation: 1 } } } }],
    ['antigravity', { type: 'PLANNER_RESPONSE', input_tokens: 7, output_tokens: 5, cache_read_tokens: 3, cache_creation_tokens: 1 }],
    ['grok', { params: { _meta: { totalTokens: 37 } } }],
  ]) {
    const file = path.join(home, provider + '.jsonl');
    writeLog(file, [record]);
    assert.deepEqual(await readLocalUsage(provider, file), provider === 'grok'
      ? { contextWindow: 37 } : { input: 7, output: 5, cacheRead: 3, cacheCreate: 1 });
  }
});

test('Codex compaction bills follow thread records and per-request models, not the final context total', () => {
  const fold = createCodexFold(createDrift('codex'));
  const usage = { input_tokens: 100, cached_input_tokens: 40, output_tokens: 50, reasoning_output_tokens: 25 };
  fold.add({ type: 'turn_context', payload: { model: 'gpt-6.2-sol' } });
  fold.add({ type: 'token_usage_record', payload: { model: 'gpt-6.2-sol', usage, thread_token_usage: usage } });
  fold.add({ type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: { ...usage, output_tokens: 45 } } } });
  const { tokens, cost } = fold.result();
  assert.deepEqual(tokens, { input: 60, cacheRead: 40, output: 50, reasoningTokens: 25, reasoningInOutput: true });
  assert.ok(cost > 0);
  assert.equal(cost, priceOf('codex', 'gpt-6.2-sol', { input: 60, cacheRead: 40, output: 50 }));
});

test('OpenCode and DeepSeek compare provider bills without modifying their stores', t => {
  const home = makeHome(t);
  const file = path.join(home, '.local/share/opencode/opencode.db');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec(`
    CREATE TABLE project (id TEXT PRIMARY KEY, worktree TEXT);
    CREATE TABLE session (id TEXT PRIMARY KEY, project_id, parent_id, directory, title, version, agent, model, cost,
      tokens_input, tokens_output, tokens_reasoning, tokens_cache_read, tokens_cache_write, time_created, time_updated, time_archived);
    CREATE TABLE message (id TEXT PRIMARY KEY, session_id, time_created, time_updated, data);
    CREATE TABLE part (id TEXT PRIMARY KEY, message_id, session_id, time_created, time_updated, data);
  `);
  db.prepare('INSERT INTO session (id, cost, tokens_input, tokens_output, tokens_reasoning, time_created, time_updated) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run('opentest', 1.25, 2500, 400, 50, +at, +at);
  db.close();
  const journal = path.join(home, '.local/state/deepseek-cc-mcp/journal.jsonl');
  const job = { job_id: 'ds_1_12345678', thread_id: 'dsth_1_12345678' };
  writeLog(journal, [
    { ...job, event: 'started', ts: +at },
    { ...job, event: 'finished', status: 'completed', ts: +at + 10,
      usage: { input_cache_miss_tokens: 2500, input_cache_hit_tokens: 10, output_tokens: 400, reasoning_tokens: 50, cost_usd: 1.25 } },
  ]);
  const before = [file, journal].map(f => fs.readFileSync(f));
  const { status, output } = run(home);
  assert.equal(status, 0, output);
  assert.match(output, /OpenCode: 1 sessions compared.*\n.*tokens 1\/1.*cost 1\/1/);
  assert.match(output, /DeepSeek MCP: 1 sessions compared.*\n.*tokens 1\/1.*cost 1\/1/);
  assert.deepEqual([file, journal].map(f => fs.readFileSync(f)), before);
});

test('unfinished DeepSeek sessions stay unverified alongside independently billed sessions', t => {
  const home = makeHome(t);
  const root = path.join(home, '.local/state/deepseek-cc-mcp');
  const first = { job_id: 'ds_1_12345678', thread_id: 'dsth_1_12345678' };
  const second = { job_id: 'ds_2_12345678', thread_id: 'dsth_2_12345678' };
  writeLog(path.join(root, 'journal.jsonl'), [
    { ...first, event: 'started', ts: +at },
    { ...first, event: 'finished', status: 'completed', ts: +at + 10,
      usage: { input_cache_miss_tokens: 100, output_tokens: 50, cost_usd: 0.25 } },
    { ...second, event: 'started', ts: +at + 20 },
  ]);
  writeLog(path.join(root, 'jobs', second.job_id, 'transcript.jsonl'), [
    { type: 'model', prompt_tokens: 42, output_tokens: 5, cost_usd: 0.10 },
  ]);
  const { status, output } = run(home);
  assert.equal(status, 0, output);
  assert.match(output, /DeepSeek MCP: 1 sessions compared.*\n.*tokens 1\/1.*cost 1\/1\n  unverified: 1/);
});

test('Oh My Pi settles multi-window usage and counts quiet sessions with no counters', t => {
  const home = makeHome(t);
  const root = path.join(home, '.omp/agent/sessions');
  const message = { type: 'message', message: { role: 'assistant', usage: { input: 100, output: 12 } } };
  writeLog(path.join(root, 'large.jsonl'), [
    { type: 'session', id: 'large' }, message,
    ...Array(150).fill({ type: 'custom', data: 'x'.repeat(65536) }), message,
  ]);
  writeLog(path.join(root, 'empty.jsonl'), [{ type: 'session', id: 'empty' }]);
  const { status, output } = run(home);
  assert.equal(status, 0, output);
  assert.match(output, /Oh My Pi: 1 sessions compared.*\n.*tokens 1\/1.*\n  missing counters: 1/);
});

test('truth prices each Haiku request at its context tier and compares projects privately', () => {
  const usage = { input: 100000, output: 10, cacheCreate: 1, cacheCreate1h: 1 };
  assert.equal(priceOf('claude', 'claude-haiku-5-5', usage), 5 * (10000 + 5 + 0.2) / 1e6);
  for (const stop_reason of ['refusal', 'stop_sequence']) {
    const fold = createClaudeFold(createDrift('claude'));
    fold.add({ type: 'assistant', message: { model: 'claude-haiku-5-5', stop_reason } });
    assert.equal(fold.result().ended, true);
  }
  const diff = compareSession({ project: '/private/a', ended: null }, { project: '/private/b' });
  assert.equal(diff[0].field, 'project');
  assert.doesNotMatch(JSON.stringify(diff), /private/);
});

test('truth independently finds Google logs and reports new types and renamed counters', t => {
  const home = makeHome(t);
  const ag = path.join(home, '.gemini/antigravity-cli/brain', LEAD, '.system_generated/logs/transcript.jsonl');
  writeLog(ag, [
    { type: 'PLANNER_RESPONSE', step_index: 1, input_tokens: 12, status: 'RUNNING' },
    { type: 'PLANNER_RESPONSE', step_index: 1, input_tokens: 0, output_tokens: 0, status: 'DONE', model: 'gemini-4-carbon' },
    { type: 'NEW_EVENT' },
  ]);
  const first = run(home);
  assert.equal(first.status, 0, first.output);
  assert.match(first.output, /Antigravity: 1 sessions compared.*\n.*tokens 1\/1/);
  assert.match(first.output, /NEW_EVENT/);
  writeLog(ag, [{ type: 'PLANNER_RESPONSE', step_index: 1, input_tokens: 0, written: 10, status: 'DONE' }]);
  writeLog(path.join(home, '.gemini/tmp/project/chats/session-drift.jsonl'), [
    { id: '1', type: 'gemini', model: 'gemini-2.5-pro', tokens: { input: 10, written: 2 } },
  ]);
  const drift = run(home);
  assert.equal(drift.status, 1);
  assert.match(drift.output, /field step\.output_tokens/);
  assert.match(drift.output, /field tokens\.output/);
});
