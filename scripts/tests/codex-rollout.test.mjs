import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import test from 'node:test';
import { makeTempDir } from './support/tmp.mjs';
import './support/adapter-fixture-env.cjs';

const home = makeTempDir('cv-codex-rollout-');
process.env.HOME = home;
process.env.CLAUDEVILLE_CODEX_STATE_DIR = path.join(home, 'state');
process.env.CLAUDEVILLE_DISABLE_GIT_ENRICHMENT = '1';
const require = createRequire(import.meta.url);
const { CodexAdapter } = require('../../claudeville/adapters/codex');
const { getJsonlDiagnostics, readJsonLines } = require('../../claudeville/adapters/shared');
const { createMcpJournal } = require('../../claudeville/adapters/lib/mcpJournal');
const dir = path.join(home, '.codex', 'sessions', '2026', '12', '01');
fs.mkdirSync(dir, { recursive: true });
test.after(() => fs.rmSync(home, { recursive: true, force: true }));
const jsonl = rows => rows.map(row => JSON.stringify(row)).join('\n') + '\n';
const event = (type, fields = {}) => ({ type: 'event_msg', payload: { type, ...fields } });
const item = (type, fields = {}) => ({ type: 'response_item', payload: { type, ...fields } });
function rollout(id, rows) {
  const file = path.join(dir, 'rollout-' + id + '.jsonl');
  fs.writeFileSync(file, jsonl([{ type: 'session_meta', payload: { id, cwd: home, model: 'gpt-5.4' } }, ...rows]));
  const adapter = new CodexAdapter();
  const session = (force = false) => adapter.getActiveSessions(60_000, { force }).find(s => s.agentId === id);
  return { adapter, file, session, detail: () => adapter.getSessionDetail('codex-' + id, home) };
}

test('Codex keeps the large tail warm across detail, backfill, and a narrower append', () => {
  const { file, session, detail } = rollout('cache', [
    ...Array(5000).fill(event('progress')),
    event('user_message', { message: 'Check this' }), ...Array(100).fill(event('progress')),
  ]);
  assert.equal(session(true).lastPrompt, 'Check this');
  detail();
  const before = getJsonlDiagnostics().codex.parsedLines;
  fs.appendFileSync(file, jsonl([event('progress')]));
  readJsonLines(file, { count: 2, source: 'codex', tailMaxBytes: 8 * 1024 * 1024 });
  assert.equal(session().lastPrompt, 'Check this');
  assert.equal(getJsonlDiagnostics().codex.parsedLines, before + 1);
});

test('Codex prioritizes a blocking sibling beyond the summary, skipping null rows and content', () => {
  const { file, session, detail } = rollout('pending', [
    event('task_started'), item('function_call', { name: 'exec_command', call_id: 'run' }),
    item('function_call', { name: 'request_user_input', call_id: 'ask' }),
    ...Array(800).fill(event('progress')), null,
    item('message', { role: 'assistant', content: [null, { type: 'output_text', text: 'Working' }] }), null,
  ]);
  const first = session(true);
  assert.equal(first.pendingTool, 'request_user_input');
  assert.equal(first.waitReason, 'question');
  assert.equal(first.lastMessage, 'Working');
  assert.equal(detail().messages[0].text, 'Working');
  fs.appendFileSync(file, jsonl([item('function_call_output', { call_id: 'ask' })]));
  assert.equal(session().pendingTool, 'exec_command');
});

test('thread totals retain compaction, model costs and the independent last context observation', () => {
  const usage = (input_tokens, cached_input_tokens, output_tokens) => ({ input_tokens, cached_input_tokens, output_tokens });
  const record = (model, usage, thread_token_usage) => ({ type: 'token_usage_record', payload: { model, usage, thread_token_usage } });
  const small = usage(100, 40, 8);
  const { session, file, detail } = rollout('tokens', [
    record('gpt-5.4', small, small), null,
    event('token_count', { info: { total_token_usage: small, last_token_usage: { total_tokens: 108 }, model_context_window: 3000 } }),
    record('gpt-6.3-astra', usage(200, 80, 16), usage(300, 120, 24)),
  ]);
  const first = session(true);
  const usageView = first.tokenUsage;
  assert.deepEqual([usageView.totalInput, usageView.cacheRead, usageView.totalOutput, usageView.turnCount], [180, 120, 24, 2]);
  assert.deepEqual([usageView.contextWindow, usageView.contextWindowMax], [108, 3000]);
  assert.equal(usageView.byModel['gpt-5.4'].totalInput, 60);
  assert.ok(Math.abs(first.estimatedCost - (60 * 10 + 40 + 8 * 80 + 120 * 8 + 80 * 0.4 + 16 * 40) / 1e6) < 1e-12);
  fs.appendFileSync(file, jsonl([record('gpt-5.4', small, usage(400, 160, 32))]));
  assert.equal(session().tokenUsage.byModel['gpt-5.4'].totalInput, 120);
  assert.equal(detail().tokenUsage.turnCount, 3);
});

test('usage counts past both tail limits, resets on rewrite and excludes cached input in per-turn logs', () => {
  const usage = { input_tokens: 100, cached_input_tokens: 90, output_tokens: 2 };
  const row = event('token_count', { info: { total_token_usage: usage } });
  const { file, session } = rollout('count', Array(5100).fill(row));
  assert.equal(session(true).tokenUsage.turnCount, 5100);
  fs.appendFileSync(file, jsonl([row]));
  assert.equal(session().tokenUsage.turnCount, 5101);
  fs.writeFileSync(file, jsonl([{ type: 'session_meta', payload: { id: 'count' } }, event('turn_complete', { usage })]));
  const view = session().tokenUsage;
  assert.deepEqual([view.turnCount, view.totalInput, view.cacheRead, view.contextWindow], [1, 10, 90, 100]);
});

test('turn metadata preserves UTF-8 split across backward chunks', () => {
  const model = 'gpt-🚀';
  const tail = jsonl(Array(65).fill(event('progress')));
  const suffix = '"}}\n' + tail;
  const pad = 65536 - Buffer.byteLength(suffix) - 2;
  const { file, session } = rollout('utf8', Array(40).fill(event('progress')));
  fs.appendFileSync(file, '{"type":"turn_context","payload":{"model":"' + model + ' '.repeat(pad) + suffix);
  assert.equal(session(true).model.trim(), model);
});

test('a newly active MCP thread can recall a cold parent on a warm poll', () => {
  const { file, session, adapter } = rollout('old', []);
  fs.utimesSync(file, 1, 1);
  assert.equal(session(true), undefined);
  adapter.readMcpThreads = () => new Map([['old', [{ endedAt: Date.now() }]]]);
  assert.equal(session().agentId, 'old');
  assert.equal(adapter.getPerfStats().rolloutDiscovery.mode, 'warm');
});

test('oversized MCP records drain across polls without interpreting their suffix as a new record', () => {
  const file = path.join(home, 'oversized.jsonl');
  const seen = [];
  const journal = createMcpJournal(file, { source: 'test', applyRecord: (_, row) => seen.push(row.id) });
  fs.writeFileSync(file, jsonl([{ id: 1 }]));
  journal.read();
  fs.appendFileSync(file, 'x'.repeat(8 * 1024 * 1024) + jsonl([{ id: 2 }, { id: 3 }]));
  for (let i = 0; i < 5; i++) journal.read();
  assert.deepEqual(seen, [1, 3]);
});

test('a long rollout finishes its bounded usage scan even without another append', () => {
  const row = event('token_count', { info: { total_token_usage: { input_tokens: 10, output_tokens: 5 } } });
  const { session } = rollout('bounded', [row, event('progress', { padding: 'x'.repeat(8 * 1024 * 1024) }), row]);
  assert.equal(session(true).tokenUsage.availability, 'partial');
  session();
  const { tokenUsage } = session();
  assert.equal(tokenUsage.availability, 'observed');
  assert.equal(tokenUsage.turnCount, 2);
});

test('Codex history marks clipped calls and standalone completions, leaving exact fits intact', () => {
  const prefix = 'a'.repeat(80);
  const command = (id, command) => event('item_completed', {
    item: { type: 'CommandExecution', id, command: ['bash', '-lc', command], exit_code: 0 },
  });
  const { session, detail } = rollout('history', [
    item('function_call', { name: 'exec_command', arguments: prefix }),
    item('function_call', { name: 'exec_command', arguments: prefix + 'b' }),
    command('short', prefix), command('long', prefix + 'c'),
  ]);
  session(true);
  assert.deepEqual(detail().toolHistory.map(row => [row.detail, row.detailTruncated]),
    [[prefix, undefined], [prefix, true], [prefix, undefined], [prefix, true]]);
});

test('Codex first usage read cannot checkpoint an append absent from the shared tail', t => {
  const count = input_tokens => event('token_count', { info: { total_token_usage: { input_tokens } } });
  const { file, session, detail } = rollout('append-race', [count(10)]);
  const original = fs.readFileSync(file);
  const read = fs.readSync;
  let appended = false;
  t.mock.method(fs, 'readSync', (fd, buffer, offset, length, position) => {
    const bytes = read(fd, buffer, offset, length, position);
    if (!appended && bytes === original.length && buffer.subarray(offset, offset + bytes).equals(original)) {
      appended = true;
      fs.appendFileSync(file, jsonl([count(20)]));
    }
    return bytes;
  });
  const first = session(true);
  assert.ok(appended);
  assert.equal(first.tokenUsage.totalInput, 20);
  assert.equal(session().tokenUsage.turnCount, 2);
  fs.appendFileSync(file, jsonl([count(30)]));
  assert.equal(detail().tokenUsage.turnCount, 3);
});

test('settling a mixed-model Codex rollout does not book lifetime re-pricing as daily spend', async () => {
  const { SpendLedger } = await import('../../claudeville/src/application/SpendLedger.js');
  const { normalizeSession } = require('../../claudeville/adapters/index');
  const ledger = new SpendLedger();
  const record = (model, total) => ({
    type: 'token_usage_record',
    payload: { model, usage: { input_tokens: 1_000_000 }, thread_token_usage: { input_tokens: total } },
  });
  const { session, file } = rollout('mixed', [
    record('gpt-5.4', 1_000_000),
    event('progress', { padding: 'x'.repeat(8 * 1024 * 1024) }),
    { type: 'turn_context', payload: { model: 'gpt-6.3-astra' } },
    record('gpt-6.3-astra', 2_000_000),
  ]);
  function observe(force) {
    const row = normalizeSession(session(force));
    ledger.observe({ ...row, id: row.sessionId, tokens: row.tokenUsage, projectPath: row.project });
    return row;
  }
  const first = observe(true);
  assert.equal(first.model, 'gpt-6.3-astra');
  assert.equal(first.tokenUsage.totalInput, 2_000_000);
  assert.equal(first.cost.usd, null);
  observe();
  const settled = observe();
  assert.equal(settled.cost.usd, 18);
  assert.equal(ledger.today.tokens, 0);
  assert.equal(ledger.today.cost, 0);
  fs.appendFileSync(file, jsonl([record('gpt-6.3-astra', 3_000_000)]));
  observe();
  assert.equal(ledger.today.tokens, 1_000_000);
  assert.equal(ledger.today.cost, 8);
});

test('a short tracker append cannot cache the old question under the new rollout signature', t => {
  const { file, session } = rollout('short-read', [
    event('task_started'), item('function_call', { name: 'request_user_input_async' }),
    event('progress', { padding: 'x'.repeat(512) }),
  ]);
  assert.equal(session(true).waitReason, 'question');
  const start = fs.statSync(file).size;
  const reply = jsonl([item('message', { role: 'user', content: 'Proceed' })]);
  fs.appendFileSync(file, reply);
  const read = fs.readSync;
  let interrupted = false;
  const mock = t.mock.method(fs, 'readSync', (fd, buffer, offset, length, position) => {
    if (!interrupted && position === start && length === reply.length) {
      interrupted = true;
      return 0;
    }
    return read(fd, buffer, offset, length, position);
  });
  assert.equal(session().waitReason, 'question');
  mock.mock.restore();
  assert.ok(interrupted);
  assert.equal(session().waitReason, null);
});

test('a torn final usage record on a settled large rollout never restarts billing', () => {
  const record = input_tokens => ({
    type: 'token_usage_record', payload: { model: 'gpt-5.4', thread_token_usage: { input_tokens, output_tokens: 0 } },
  });
  const { file, session } = rollout('torn', [record(10), event('progress', { padding: 'x'.repeat(8 * 1024 * 1024) }), record(20)]);
  session(true);
  session();
  assert.equal(session().tokenUsage.turnCount, 2);
  const row = JSON.stringify(record(30));
  fs.appendFileSync(file, row.slice(0, -2));
  assert.equal(session().tokenUsage.totalInput, 20);
  fs.appendFileSync(file, row.slice(-2));
  const current = session();
  assert.equal(current.tokenUsage.availability, 'observed');
  assert.equal(current.tokenUsage.turnCount, 3);
  assert.equal(current.tokenUsage.totalInput, 30);
  assert.ok(current.estimatedCost > 0);
  fs.appendFileSync(file, '\n');
  assert.equal(session().tokenUsage.turnCount, 3);
});

test('a completed long turn_context clears the old bypass mode and updates the model', () => {
  const { file, session } = rollout('policy', [
    { type: 'turn_context', payload: { model: 'gpt-5.4', approval_policy: 'never' } },
  ]);
  assert.equal(session(true).permissionMode, 'bypassPermissions');
  fs.appendFileSync(file, '{"type":"turn_context","payload":{"padding":"' + 'x'.repeat(96000));
  session();
  fs.appendFileSync(file, '","model":"gpt-6.2-sol","approval_policy":"on-request"}}\n' + jsonl(Array(80).fill(event('progress'))));
  const next = session();
  assert.equal(next.model, 'gpt-6.2-sol');
  assert.equal(next.permissionMode, null);
});

test('Codex distinguishes empty, partial and zero usage and normalizes quota keys', () => {
  for (const [expected, usage] of [
    ['unavailable', {}], ['partial', { input_tokens: 0 }], ['observed', { input_tokens: 0, output_tokens: 0 }],
  ]) {
    const { session } = rollout('coverage-' + expected, [event('token_count', { info: { total_token_usage: usage } })]);
    assert.equal(session(true).tokenUsage.availability, expected);
  }
  const { deriveCodexTurnState } = require('../../claudeville/adapters/codex')._test;
  for (const info of ['usage_limit_exceeded', 'rateLimitExceeded', 'quota_exceeded', { rate_limited: { http_status_code: 429 } }]) {
    const state = deriveCodexTurnState([event('task_complete', { error: { codex_error_info: info } })]);
    assert.equal(state.apiError.kind, 'rate_limit');
  }
});

test('credit changes accept a signed decimal and full invalidation forgets the account', () => {
  const { adapter, file, session } = rollout('credits', []);
  const readings = ['+5', '+4.25'].map((balance, index) => ({
    timestamp: new Date(Date.now() + index * 1000).toISOString(),
    ...event('token_count', { rate_limits: { limit_id: 'codex', credits: { balance } } }),
  }));
  fs.writeFileSync(file, jsonl([{ type: 'session_meta', payload: { id: 'credits', creator_account_id: 'sample' } }, ...readings]));
  session(true);
  assert.equal(adapter.getRateLimitObservation().creditChange.delta, -0.75);
  adapter.invalidateCaches();
  assert.equal(adapter.getRateLimitObservation(), null);
});
