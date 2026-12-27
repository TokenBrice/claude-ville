import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { makeTempDir } from './support/tmp.mjs';
import './support/adapter-fixture-env.cjs';

const home = makeTempDir('cv-codex-tail-');
process.env.HOME = process.env.USERPROFILE = home;
process.env.CLAUDEVILLE_CODEX_STATE_DIR = path.join(home, 'state');
process.env.CLAUDEVILLE_DISABLE_GIT_ENRICHMENT = '1';
const require = createRequire(import.meta.url);
const { CodexAdapter, _test } = require('../../claudeville/adapters/codex');
const {
  clearTailCache, getJsonlDiagnostics, getTailCacheDiagnostics, readJsonLines, readByteRangeText,
} = require('../../claudeville/adapters/shared');
const root = path.join(home, '.codex');
const dir = path.join(root, 'sessions', '2026', '12', '01');
const index = path.join(root, 'session_index.jsonl');
const line = row => JSON.stringify(row) + '\n';
const event = (type, fields) => ({ type: 'event_msg', payload: { type, ...fields } });
const response = (type, fields) => ({ type: 'response_item', payload: { type, ...fields } });
const adapter = new CodexAdapter();
const scan = (force = false) => adapter.getActiveSessions(600_000, { force });

test.beforeEach(() => fs.mkdirSync(dir, { recursive: true }));
test.afterEach(() => {
  adapter.invalidateCaches();
  fs.rmSync(root, { recursive: true, force: true });
});
test.after(() => fs.rmSync(home, { recursive: true, force: true }));

function rollout(id, rows) {
  const file = path.join(dir, 'rollout-' + id + '.jsonl');
  const meta = { type: 'session_meta', payload: { id: 'thread-' + id, cwd: home, model: 'gpt-5' } };
  fs.writeFileSync(file, [meta, ...rows].map(line).join(''));
  return file;
}

test('360 active rollouts and their names stay warm even after shared tail eviction', t => {
  const count = 360;
  const output = 'x'.repeat(32 * 1024);
  const names = [];
  for (let i = 0; i < count; i++) {
    rollout(i, [
      event('task_started'),
      response('function_call', { name: 'exec_command', arguments: 'pwd', call_id: 'cmd' }),
      response('function_call_output', { call_id: 'cmd', output }),
      event('token_count', { info: { total_token_usage: { input_tokens: i + 1 } } }),
    ]);
    names.push(line({ id: 'thread-' + i, thread_name: 'Session ' + i }));
  }
  fs.writeFileSync(index, names.join(''));
  const first = scan(true);
  assert.equal(first.length, count);
  const cold = getTailCacheDiagnostics();
  const lines = getJsonlDiagnostics().codex.parsedLines;
  clearTailCache('codex');
  const warm = scan();
  const after = getTailCacheDiagnostics().parsed;
  const parsed = getJsonlDiagnostics().codex.parsedLines - lines;
  t.diagnostic(JSON.stringify({
    cachedBytes: cold.estimatedBytes, warmHeadBytes: after.headBytesRead - cold.parsed.headBytesRead,
    warmTailBytes: after.bytesRead - cold.parsed.bytesRead, warmParsedLines: parsed,
  }));
  assert.equal(warm.length, count);
  assert.equal(warm.find(s => s.agentId === 'thread-123').name, 'Session 123');
  assert.equal(warm.find(s => s.agentId === 'thread-123').tokenUsage.totalInput, 124);
  assert.equal(adapter.getPerfStats().rolloutDiscovery.mode, 'warm');
  assert.equal(after.headBytesRead, cold.parsed.headBytesRead);
  assert.equal(after.bytesRead, cold.parsed.bytesRead);
  assert.equal(parsed, 0);
  assert.equal(cold.entries, count);
  assert.ok(cold.estimatedBytes < 4096 * count);
  fs.appendFileSync(index, line({ id: 'thread-123', thread_name: 'New name' }));
  assert.equal(scan().find(s => s.agentId === 'thread-123').name, 'New name');
  assert.equal(getJsonlDiagnostics().codex.parsedLines, lines + 1);
});

test('newest admission at capacity cannot displace another rollout needed later in the pass', () => {
  const now = Date.now();
  const files = Array.from({ length: 1024 }, (_, i) => {
    const file = rollout(i, []);
    const at = new Date(now - i);
    fs.utimesSync(file, at, at);
    return file;
  });
  assert.equal(scan(true).length, files.length);
  // The newest file was folded first and is oldest in insertion order.
  // Retire the last file, then let a newer file enter ahead of that first hit.
  fs.utimesSync(files.at(-1), 1, 1);
  const newest = rollout('new', []);
  const at = new Date(now + 1000);
  fs.utimesSync(newest, at, at);
  clearTailCache('codex');
  const before = getTailCacheDiagnostics().parsed;
  assert.equal(scan(true).length, files.length);
  const after = getTailCacheDiagnostics().parsed;
  assert.equal(after.parsePasses - before.parsePasses, 1);
  assert.equal(after.headBytesRead - before.headBytesRead, fs.statSync(newest).size);
  assert.equal(adapter.getPerfStats().rolloutDiscovery.earlyMetadataEntries, files.length);
  assert.equal(adapter.getPerfStats().rolloutDiscovery.turnMetadataEntries, files.length);
});

test('projected commands keep Git evidence, result flags, usage, working files and detail previews', () => {
  const large = 'x'.repeat(256 * 1024);
  const rows = [
    event('task_started'),
    response('message', { role: 'user', content: 'Check the build' }),
    response('custom_tool_call', { call_id: 'custom', name: 'apply_patch', input: 'change' }),
    response('custom_tool_call_output', { call_id: 'custom', output: large, usage: { input_tokens: 12 } }),
    event('item_completed', { item: { type: 'FileChange', changes: { 'src/a.js': { diff: large } } } }),
    response('function_call', { call_id: 'legacy', name: 'shell', arguments: 'git push origin main' }),
    event('exec_command_end', { call_id: 'legacy', exit_code: 1, stderr: ' ! [rejected] main -> main (non-fast-forward)' }),
    response('function_call_output', { call_id: 'legacy', output: large }),
    event('item_completed', { item: {
      type: 'CommandExecution', command: ['bash', '-lc', 'git commit -m ship'], exit_code: 0,
      aggregated_output: large + '\n[main 1a2b3c4] ship\n',
    } }),
    event('item_completed', { item: {
      type: 'CommandExecution', id: 'build', command: 'make', exit_code: 2,
      duration: { secs: 1, nanos: 500000000 }, stderr: '  build failed ' + large, stdout: large,
    } }),
    event('item_completed', { item: { type: 'CommandExecution', command: 'silent', aggregated_output: '  ' } }),
    event('item_completed', { item: { type: 'CommandExecution', command: 'unknown' } }),
  ].map(row => ({ ...row, timestamp: new Date().toISOString() }));
  rollout('output', rows);
  const [session] = scan(true);
  const before = getTailCacheDiagnostics();
  const detail = adapter.getSessionDetail(session.sessionId);
  assert.equal(getTailCacheDiagnostics().parsed.parsedLines, before.parsed.parsedLines);
  assert.ok(before.estimatedBytes < 150 * 1024, 'only the bounded Git output window and summaries survive');
  assert.equal(session.pendingTool, null);
  assert.equal(session.lastPrompt, 'Check the build');
  assert.equal(session.tokenUsage.totalInput, 12);
  assert.equal(session.workingSet[0].path, path.join('src', 'a.js'));
  assert.deepEqual(session.lastResults.slice(0, 3).map(item => item.noOutput), [null, true, false]);
  assert.equal(detail.messages[0].text, 'Check the build');
  const build = detail.toolHistory.find(row => row.detail === 'make');
  assert.equal(build.toolStderr, ('build failed ' + large).slice(0, 200));
  assert.equal(build.durationMs, 1500);
  assert.equal(session.gitEvents.find(event => event.type === 'commit').sha, '1a2b3c4');
  assert.equal(session.gitEvents.find(event => event.type === 'push').status, 'rejected');
  assert.deepEqual(session.gitEvents, _test.getGitEvents(null, {
    project: home, provider: 'codex', sessionId: session.sessionId,
  }, rows));
});

test('unresolved Git folds retry after 30 seconds or immediately on a Git change', t => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  rollout('git', [response('function_call', { call_id: 'git', arguments: 'git commit -m pending' })]);
  const passes = () => getTailCacheDiagnostics().parsed.parsePasses;
  assert.equal(scan(true)[0].gitEvents[0].unresolved, true);
  clearTailCache('codex');
  const cold = passes();
  now += 29_999;
  assert.equal(scan()[0].gitEvents[0].unresolved, true);
  assert.equal(passes(), cold);
  now++;
  scan();
  assert.equal(passes(), cold + 1);
  clearTailCache('codex');
  adapter.invalidateCachesForDirty({ kind: 'git', project: home });
  scan();
  assert.equal(passes(), cold + 2);
  t.after(() => fs.rmSync(path.join(home, '.git'), { recursive: true, force: true }));
  fs.mkdirSync(path.join(home, '.git'));
  fs.writeFileSync(path.join(home, '.git', 'HEAD'), 'ref: refs/heads/main\n');
  assert.equal(scan()[0].gitEvents[0].repoRoot, fs.realpathSync(home));
});

test('source totals follow projected appends, hits, replacement and selective clearing', () => {
  const a = path.join(root, 'a.jsonl');
  const b = path.join(root, 'b.jsonl');
  const row = line({ id: 'α', data: 'x'.repeat(4096) });
  const options = { count: 2, source: 'a', project: value => value.id };
  fs.writeFileSync(a, row);
  fs.writeFileSync(b, row);
  const range = readByteRangeText(a, 0, Buffer.byteLength(row));
  assert.equal(range.buffer.length, Buffer.byteLength(row));
  assert.equal(range.text, row);
  assert.deepEqual(readJsonLines(a, options), ['α']);
  const first = getTailCacheDiagnostics();
  assert.ok(first.estimatedBytes < 1024);
  readJsonLines(b, { source: 'b' });
  const combined = getTailCacheDiagnostics();
  const bytesB = combined.estimatedBytes - first.estimatedBytes;
  const projectionB = combined.parsed.projectionBytes - first.parsed.projectionBytes;
  fs.appendFileSync(a, row);
  assert.deepEqual(readJsonLines(a, options), ['α', 'α']);
  const updated = getTailCacheDiagnostics();
  readJsonLines(a, options);
  assert.equal(getTailCacheDiagnostics().estimatedBytes, updated.estimatedBytes);
  clearTailCache('b');
  const remaining = getTailCacheDiagnostics();
  assert.ok(remaining.estimatedBytes > first.estimatedBytes);
  assert.equal(remaining.estimatedBytes, updated.estimatedBytes - bytesB);
  assert.equal(remaining.parsed.projectionBytes, updated.parsed.projectionBytes - projectionB);
  assert.deepEqual(readJsonLines(a, { ...options, source: 'b', project: obj => obj.data.length }), [4096, 4096]);
  clearTailCache('a');
  assert.equal(getTailCacheDiagnostics().entries, 1);
  clearTailCache('b');
  assert.equal(getTailCacheDiagnostics().estimatedBytes, 0);
  assert.equal(getTailCacheDiagnostics().parsed.projectionBytes, 0);
});
