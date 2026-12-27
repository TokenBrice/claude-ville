import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import './support/adapter-fixture-env.cjs';
import { makeTempDir } from './support/tmp.mjs';

const home = makeTempDir('cv-nfs-antigravity-');
test.after(() => fs.rmSync(home, { recursive: true, force: true }));
process.env.HOME = process.env.USERPROFILE = home;

const require = createRequire(import.meta.url);
const { AntigravityAdapter } = require('../../claudeville/adapters/antigravity.js');
const { clearTailCache, getTailCacheDiagnostics } = require('../../claudeville/adapters/shared.js');
const portraits = require('../../claudeville/services/portraitRenderer.js');

function writeTranscript(root, id, steps, now) {
  const logs = path.join(root, 'brain', id, '.system_generated', 'logs');
  fs.mkdirSync(logs, { recursive: true });
  const file = path.join(logs, 'transcript.jsonl');
  fs.writeFileSync(file, steps.map((step, step_index) => JSON.stringify({ step_index, ...step })).join('\n') + '\n');
  fs.utimesSync(file, new Date(now), new Date(now));
  return file;
}

test('Antigravity keeps 500 active summaries warm across scans and evicts cold history first', () => {
  const rootDir = path.join(home, 'capacity');
  let now = Date.now();
  const adapter = new AntigravityAdapter({ rootDir, now: () => now, readLocks: () => '' });
  const steps = [{ type: 'USER_INPUT', content: 'hello' }];
  for (let i = 0; i < 500; i++) writeTranscript(rootDir, 'live-' + i, steps, now);
  assert.equal(adapter.getActiveSessions().length, 500);
  adapter.getActiveSessions();
  assert.equal(adapter.getPerfStats().cacheHits, 500);
  assert.equal(adapter.getPerfStats().cacheMisses, 500);

  // Old enough to be inactive but still scanned for potential parent links.
  for (let i = 0; i < 530; i++) writeTranscript(rootDir, 'old-' + i, steps, now - 3_590_000);
  assert.equal(adapter.getActiveSessions().length, 500);
  const before = adapter.getPerfStats();
  assert.equal(before.parsedEntries, 1024);
  adapter.getActiveSessions();
  assert.equal(adapter.getPerfStats().cacheMisses - before.cacheMisses, 6);
  assert.equal(adapter.getPerfStats().parsedEntries, 1024);

  // Once the cold rows leave the discovery grace period, every active row hits.
  now += 20_000;
  const hits = adapter.getPerfStats().cacheHits;
  adapter.getActiveSessions();
  assert.equal(adapter.getPerfStats().cacheHits - hits, 500);
});

test('Antigravity projects large outputs without losing late exits, lineage, intent, usage or detail', () => {
  clearTailCache();
  const rootDir = path.join(home, 'outputs');
  const now = Date.now();
  const adapter = new AntigravityAdapter({ rootDir, now: () => now, readLocks: () => '' });
  const child = '22222222-2222-4222-8222-222222222222';
  const padding = 'x'.repeat(512 * 1024);
  const file = writeTranscript(rootDir, 'parent', [
    { type: 'USER_INPUT', content: 'Check the build' },
    {
      type: 'PLANNER_RESPONSE', created_at: now, input_tokens: 12, output_tokens: 3,
      tool_calls: [
        { name: 'invoke_subagent', args: { Role: 'Reviewer' } },
        { name: 'run_command', args: { CommandLine: 'npm test', toolSummary: '"Check results"' } },
      ],
    },
    { type: 'GENERIC', status: 'DONE', content: padding + child },
    { type: 'GENERIC', status: 'DONE', content: padding + '\nCommand exited with code 17.' },
  ], now);
  writeTranscript(rootDir, child, [{ type: 'USER_INPUT', content: 'Review' }], now);
  const sessions = adapter.getActiveSessions();
  const parent = sessions.find(s => s.sourceSessionId === 'parent');
  const delegate = sessions.find(s => s.sourceSessionId === child);
  assert.equal(delegate.parentSessionId, parent.sessionId);
  assert.equal(delegate.agentName, 'Reviewer');
  assert.equal(parent.dialogue.text, 'Check results');
  assert.equal(parent.tokenUsage.input, 12);
  assert.equal(parent.lastResults[0].exitCode, 17);
  assert.equal(parent.lastResults[0].noOutput, false);
  const detail = adapter.getSessionDetail(parent.sessionId);
  assert.equal(detail.messages[0].text, 'Check the build');
  assert.equal(detail.toolHistory.at(-1).input, 'npm test');
  assert.deepEqual(detail.tokenUsage, parent.tokenUsage);
  const { projectionBytes, reusedLines } = getTailCacheDiagnostics().parsed;
  assert.ok(projectionBytes < 300 * 1024, 'large raw tool outputs should not remain in the tail cache');

  fs.appendFileSync(file, '{"step_index":4,"type":"PLANNER_RESPONSE","status":"DONE","content":"Finished"}\n');
  const updated = adapter.getSessionDetail(parent.sessionId);
  assert.equal(updated.finalMessage.text, 'Finished');
  assert.ok(getTailCacheDiagnostics().parsed.reusedLines > reusedLines);
});

const portrait = { model: 'claude-opus-5-5', provider: 'claude', agentId: 'nfs', size: 32 };

test('portrait hits skip stats until expiry, then refresh signatures and invalidate changed metadata', t => {
  portraits.clearPortraitCache();
  t.after(() => portraits.clearPortraitCache());
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const stat = fs.statSync;
  let changed = false;
  const spy = t.mock.method(fs, 'statSync', (file, ...args) => {
    const info = stat(file, ...args);
    if (changed && path.basename(file) === 'manifest.yaml') info.mtimeMs += 1;
    return info;
  });
  const first = portraits.renderAgentPortrait(portrait);
  assert.ok(first);
  assert.equal(spy.mock.callCount(), 2);
  spy.mock.resetCalls();
  now += 4_999;
  for (let i = 0; i < 500; i++) assert.equal(portraits.renderAgentPortrait(portrait), first);
  portraits.getPortraitStatus();
  assert.equal(spy.mock.callCount(), 0);
  now++;
  assert.equal(portraits.renderAgentPortrait(portrait), first);
  assert.equal(spy.mock.callCount(), 2);
  changed = true;
  assert.equal(portraits.renderAgentPortrait(portrait), first);
  assert.equal(spy.mock.callCount(), 2);
  now += 5_000;
  assert.notEqual(portraits.renderAgentPortrait(portrait), first);
  assert.equal(spy.mock.callCount(), 4);
});

test('portrait LRU keeps the 512 most recently used images', () => {
  portraits.clearPortraitCache();
  const render = n => portraits.renderAgentPortrait({ ...portrait, teamTrim: '#' + n.toString(16).padStart(6, '0') });
  const first = render(0);
  const second = render(1);
  for (let n = 2; n < 512; n++) render(n);
  assert.equal(render(0), first);
  render(512);
  assert.equal(portraits.getPortraitCacheStats().portraits, 512);
  assert.equal(render(0), first);
  assert.notEqual(render(1), second);
});
