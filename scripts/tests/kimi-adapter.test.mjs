import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { makeOwnedTempDir } from './support/tmp.mjs';

const require = createRequire(import.meta.url);

function isolatedAdapter(t) {
  const root = makeOwnedTempDir(t, 'cv-kimi-');
  const modulePath = require.resolve('../../claudeville/adapters/kimi.js');
  const previous = require.cache[modulePath];
  delete require.cache[modulePath];
  t.after(() => {
    if (previous) require.cache[modulePath] = previous;
    else delete require.cache[modulePath];
  });
  for (const key of ['HOME', 'USERPROFILE']) {
    const original = process.env[key];
    process.env[key] = root;
    t.after(() => {
      if (original === undefined) delete process.env[key];
      else process.env[key] = original;
    });
  }
  const { KimiAdapter } = require(modulePath);
  return { root, adapter: new KimiAdapter() };
}

test('legacy Kimi storage does not enable discovery, detail or watches', t => {
  const { root, adapter } = isolatedAdapter(t);
  const legacy = path.join(root, '.kimi', 'sessions', 'workspace', 'old');
  fs.mkdirSync(legacy, { recursive: true });
  fs.writeFileSync(path.join(legacy, 'wire.jsonl'), JSON.stringify({
    timestamp: Date.now() / 1000,
    message: { type: 'ContentPart', payload: { type: 'text', text: 'Legacy text' } },
  }) + '\n');
  assert.equal(adapter.homeDir, path.join(root, '.kimi-code'));
  assert.equal(adapter.isAvailable(), false);
  assert.deepEqual(adapter.getActiveSessions(60_000), []);
  assert.deepEqual(adapter.getSessionDetail('kimi-old').messages, []);
  assert.deepEqual(adapter.getWatchPaths(), []);

  const main = path.join(adapter.homeDir, 'sessions', 'workspace', 'current', 'agents', 'main');
  fs.mkdirSync(main, { recursive: true });
  fs.writeFileSync(path.join(main, 'wire.jsonl'), '{}\n');
  adapter.invalidateCaches();
  assert.equal(adapter.isAvailable(), true);
  const sessions = adapter.getActiveSessions(60_000);
  assert.deepEqual(sessions.map(row => row.sessionId), ['kimi-current']);
  assert.deepEqual(adapter.getSessionDetail('kimi-old').messages, []);
  const paths = adapter.getWatchPaths({ sessions });
  assert.ok(paths.some(row => row.path === path.join(main, 'wire.jsonl')));
  assert.ok(paths.every(row => !row.path.split(path.sep).includes('.kimi')));
});

test('Kimi uses the newest appended index row for discovery and detail', t => {
  const { adapter } = isolatedAdapter(t);
  const sessionDir = path.join(adapter.homeDir, 'sessions', 'workspace', 'current');
  const main = path.join(sessionDir, 'agents', 'main');
  fs.mkdirSync(main, { recursive: true });
  fs.writeFileSync(path.join(main, 'wire.jsonl'), '{}\n');
  const index = path.join(adapter.homeDir, 'session_index.jsonl');
  const append = workDir => fs.appendFileSync(index, JSON.stringify({ sessionId: 'current', sessionDir, workDir }) + '\n');

  append('/old');
  assert.equal(adapter.getActiveSessions(60_000)[0].project, '/old');
  append('/new');
  assert.equal(adapter.getActiveSessions(60_000)[0].project, '/new');
  assert.equal(adapter.getSessionDetail('kimi-current').project, '/new');
});

test('Kimi counts all usage and bounds prototype-safe model buckets including a provisional row', t => {
  const { root, adapter } = isolatedAdapter(t);
  const session = path.join(root, '.kimi-code', 'sessions', 'workspace', 'models');
  const main = path.join(session, 'agents', 'main');
  fs.mkdirSync(main, { recursive: true });
  fs.writeFileSync(path.join(session, 'state.json'), JSON.stringify({ workDir: root, agents: { main: {} } }));
  const models = ['__proto__', 'constructor', ...Array.from({ length: 70 }, (_, i) => 'model-' + i), '__proto__'];
  fs.writeFileSync(path.join(main, 'wire.jsonl'), models.map(model => JSON.stringify({
    type: 'usage.record', time: Date.now(), model, usage: { inputOther: 1, output: 1 },
  })).join('\n'));
  const { input, byModel } = adapter.getActiveSessions(60_000)[0].tokenUsage;
  assert.equal(input, models.length);
  assert.equal(Object.keys(byModel).length, 64);
  assert.equal(byModel.__proto__.input, 2);
  assert.equal(byModel.constructor.output, 1);
  assert.equal(Object.hasOwn(Object.prototype, 'input'), false);
});
