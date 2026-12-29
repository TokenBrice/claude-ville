import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import test from 'node:test';
import { makeTempDir } from './support/tmp.mjs';

const require = createRequire(import.meta.url);

function geminiFixture(t) {
  const home = makeTempDir('cv-gemini-');
  const savedHome = process.env.HOME;
  const savedUserProfile = process.env.USERPROFILE;
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  t.after(() => {
    delete require.cache[require.resolve('../../claudeville/adapters/gemini.js')];
    if (savedHome === undefined) delete process.env.HOME;
    else process.env.HOME = savedHome;
    if (savedUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = savedUserProfile;
    fs.rmSync(home, { recursive: true, force: true });
  });

  const { GeminiAdapter } = require('../../claudeville/adapters/gemini.js');
  const adapter = new GeminiAdapter();
  const filePath = path.join(home, '.gemini', 'tmp', 'project-hash', 'chats', 'session-probe.json');
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  return { adapter, filePath };
}

test('Gemini skips oversized JSON, caches the rejection, and reads the file again when it shrinks', (t) => {
  const { adapter, filePath } = geminiFixture(t);
  const session = content => JSON.stringify({ sessionId: 'probe', messages: [{ type: 'user', content }] });
  fs.writeFileSync(filePath, session('First prompt'));
  assert.equal(adapter.getActiveSessions(60_000)[0].sessionId, 'gemini-probe');
  assert.ok(adapter.getPerfStats().parsedSessionBytes > 0);

  fs.truncateSync(filePath, 16 * 1024 * 1024 + 1);
  const openSync = t.mock.method(fs, 'openSync');
  const readFileSync = t.mock.method(fs, 'readFileSync');
  const scan = () => adapter.getActiveSessions(60_000);
  assert.deepEqual(scan(), []);
  const rejected = adapter.getPerfStats();
  assert.equal(rejected.parsedSessionRejected, 1);
  assert.equal(rejected.parsedSessionEntries, 1);
  assert.equal(rejected.parsedSessionBytes, 0);

  assert.deepEqual(scan(), []);
  assert.deepEqual(adapter.getSessionDetail('gemini-probe').messages, []);
  assert.deepEqual(adapter.getPerfStats(), rejected);
  for (const spy of [openSync, readFileSync]) {
    assert.equal(spy.mock.calls.some(call => call.arguments[0] === filePath), false);
  }

  fs.writeFileSync(filePath, session('Recovered prompt'));
  assert.equal(scan()[0].sessionId, 'gemini-probe');
  assert.equal(adapter.getSessionDetail('gemini-probe').messages[0].text, 'Recovered prompt');
  assert.ok(adapter.getPerfStats().parsedSessionBytes > 0);
});

test('Gemini prices only observed token fields and preserves incomplete turn coverage', (t) => {
  const { adapter, filePath } = geminiFixture(t);
  const { decorateSessionPresentation } = require('../../claudeville/adapters/sessionPresentation.js');
  const fixtures = {
    empty: [{}],
    invalid: [{ input_tokens: null, output: ' ', cached: false, cache_write: -1, thoughts: [] }],
    unsplit: [{ totalTokenCount: 70 }],
    zero: [{ input: 0, output: '0' }],
    partial: [{ input: 10 }],
    mixed: [{ output: 4 }, { input: 10, output: 0 }],
    missing: [{ input: 10, output: 0 }, {}],
    cache: [{ cached: 100 }],
    cli: [{ input: 100_000, cached: 90_000, output: 0 }],
    thinking: [{ thoughts: 2 }],
    aliases: [{
      input_tokens: null, promptTokenCount: '110', output_tokens: '', candidatesTokenCount: 4,
      cached_input_tokens: null, cachedContentTokenCount: 100, cache_creation_input_tokens: null, cache_write: 3,
      reasoning_tokens: null, thoughtsTokenCount: 2, totalTokenCount: null, total: 150,
    }],
  };
  for (const [id, turns] of Object.entries(fixtures)) {
    const messages = turns.map(tokens => ({ type: 'gemini', model: 'gemini-2.5-flash', tokens }));
    fs.writeFileSync(path.join(path.dirname(filePath), `session-${id}.json`), JSON.stringify({ sessionId: id, messages }));
  }
  const sessions = adapter.getActiveSessions(60_000).map(decorateSessionPresentation);
  function check(id, availability, usd) {
    const { sessionId, tokenUsage, cost } = sessions.find(session => session.sessionId === `gemini-${id}`);
    assert.deepEqual(adapter.getSessionDetail(sessionId).tokenUsage, tokenUsage);
    assert.equal(tokenUsage.availability, availability, id);
    assert.equal(cost.availability, availability, id);
    assert.equal(cost.usd, usd, id);
    return tokenUsage;
  }
  assert.equal(check('empty', 'unavailable', null).turnCount, 0);
  check('invalid', 'unavailable', null);
  assert.equal(check('unsplit', 'unavailable', null).contextWindow, 70);
  assert.equal(check('zero', 'observed', 0).turnCount, 1);
  check('partial', 'partial', 3e-6);
  check('mixed', 'partial', 13e-6);
  check('missing', 'partial', 3e-6);
  check('cache', 'partial', 3e-6);
  const cli = check('cli', 'observed', 0.0057);
  assert.equal(cli.totalInput, 10_000);
  assert.equal(cli.cacheRead, 90_000);
  assert.equal(cli.contextWindow, 100_000);
  check('thinking', 'partial', 5e-6);
  const aliases = check('aliases', 'observed', 21e-6);
  assert.equal(aliases.totalInput, 10);
  assert.equal(aliases.cacheCreate, 3);
  assert.equal(aliases.reasoningTokens, 2);
  assert.equal(aliases.reasoningInOutput, false);
  assert.equal(aliases.contextWindow, 150);
});

test('Gemini ignores unknown rewind targets and prices cached prompt input only once', t => {
  const { adapter, filePath } = geminiFixture(t);
  const records = [
    { sessionId: 'probe' },
    { id: 'start', type: 'user', content: 'Start' },
    { id: 'answer', type: 'gemini', content: 'First', tokens: { promptTokenCount: 50, cachedContentTokenCount: 30, candidatesTokenCount: 5 } },
    { $rewindTo: 'missing' },
    { id: 'discard', type: 'gemini', content: 'Remove', tokens: { input: 100 } },
    { $rewindTo: 'discard' },
  ];
  fs.writeFileSync(filePath + 'l', records.map(row => JSON.stringify(row)).join('\n'));
  const { tokenUsage } = adapter.getActiveSessions(60000)[0];
  assert.equal(tokenUsage.totalInput, 20);
  assert.equal(tokenUsage.cacheRead, 30);
  assert.equal(tokenUsage.contextWindow, 55);
  assert.equal(tokenUsage.turnCount, 1);
});

test('Gemini slug markers override the project registry and both log formats retain earlier tools', t => {
  const { adapter, filePath } = geminiFixture(t);
  const dir = path.dirname(filePath);
  const fixture = path.resolve(import.meta.dirname, '../adapters/fixtures/gemini');
  for (const name of ['session-current.jsonl', 'session-legacy.json']) {
    fs.copyFileSync(path.join(fixture, name), path.join(dir, name));
  }
  const marker = path.join(dir, '..', '.project_root');
  fs.writeFileSync(path.join(dir, '../../../projects.json'), JSON.stringify({ projects: { '/code/hyphen-name': 'project-hash' } }));
  const scan = () => adapter.getActiveSessions(60000);
  const legacy = scan().find(s => s.sourceSessionId === 'legacy');
  assert.deepEqual([legacy.project, legacy.lastTool, legacy.lastMessage], ['/code/hyphen-name', 'read_file', 'Reviewed']);
  fs.writeFileSync(marker, '/other/repo-name\n');
  const current = scan().find(s => s.sourceSessionId === 'current');
  assert.deepEqual([current.project, current.pendingTool, current.waitReason], ['/other/repo-name', 'exit_plan_mode', 'plan_review']);
  assert.deepEqual([current.model, current.tokenUsage.totalInput, current.lastMessage], ['gemini-2.5-pro', 50, 'Confirmed']);
  assert.equal(adapter.getPerfStats().hashToPathEntries, 0);
  for (const names of [['ask_user', 'read_file'], ['read_file', 'ask_user']]) {
    fs.appendFileSync(path.join(dir, 'session-current.jsonl'), JSON.stringify({
      type: 'gemini', id: 'b', toolCalls: names.map(name => ({ name })),
    }) + '\n');
    assert.equal(scan().find(s => s.sourceSessionId === 'current').pendingTool, 'ask_user');
  }
});

test('Gemini folds past the legacy byte cap and resumes at a torn patch', t => {
  const { adapter, filePath } = geminiFixture(t);
  const log = filePath + 'l';
  fs.writeFileSync(log, '{"sessionId":"large"}\n{"id":"a","type":"gemini","content":"First"}\n');
  const row = JSON.stringify({ id: 'info', type: 'info', data: 'x'.repeat(65536) }) + '\n';
  fs.appendFileSync(log, row.repeat(257) + '{"$patch":{"id":"a","content":"Last');
  assert.equal(adapter.getActiveSessions(60000)[0].lastMessage, 'First');
  fs.appendFileSync(log, '"}}\n');
  adapter.invalidateCachesForDirty({ kind: 'transcript', path: log });
  const spy = t.mock.method(fs, 'readSync');
  assert.equal(adapter.getActiveSessions(60000)[0].lastMessage, 'Last');
  assert.ok(spy.mock.calls.reduce((sum, call) => sum + call.result, 0) < 1024);
});

test('legacy Gemini hash misses survive reconciliation until a candidate directory changes', async t => {
  const { createHash } = await import('node:crypto');
  const { adapter, filePath } = geminiFixture(t);
  const candidate = path.join(process.env.HOME, 'Projects', 'new-repo');
  const hash = createHash('sha256').update(candidate).digest('hex');
  const file = path.join(process.env.HOME, '.gemini', 'tmp', hash, 'chats', path.basename(filePath));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '{"messages":[]}');
  assert.equal(adapter.getActiveSessions(60000)[0].project, null);
  adapter.invalidateCachesForDirty({ kind: 'reconcile' });
  assert.equal(adapter.getPerfStats().hashToPathEntries, 1);
  fs.mkdirSync(candidate, { recursive: true });
  adapter.invalidateCachesForDirty({ kind: 'reconcile' });
  assert.equal(adapter.getActiveSessions(60000)[0].project, candidate);
});
