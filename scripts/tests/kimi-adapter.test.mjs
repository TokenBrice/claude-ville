import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { makeOwnedTempDir } from './support/tmp.mjs';

const require = createRequire(import.meta.url);

test('Kimi counts all usage and bounds prototype-safe model buckets including a provisional row', t => {
  const root = makeOwnedTempDir(t, 'cv-kimi-models-');
  const home = process.env.HOME;
  process.env.HOME = root;
  t.after(() => {
    if (home === undefined) delete process.env.HOME;
    else process.env.HOME = home;
  });
  const { KimiAdapter } = require('../../claudeville/adapters/kimi.js');
  const session = path.join(root, '.kimi-code', 'sessions', 'workspace', 'models');
  const main = path.join(session, 'agents', 'main');
  fs.mkdirSync(main, { recursive: true });
  fs.writeFileSync(path.join(session, 'state.json'), JSON.stringify({ workDir: root, agents: { main: {} } }));
  const models = ['__proto__', 'constructor', ...Array.from({ length: 70 }, (_, i) => 'model-' + i), '__proto__'];
  fs.writeFileSync(path.join(main, 'wire.jsonl'), models.map(model => JSON.stringify({
    type: 'usage.record', time: Date.now(), model, usage: { inputOther: 1, output: 1 },
  })).join('\n'));
  const { input, byModel } = new KimiAdapter().getActiveSessions(60_000)[0].tokenUsage;
  assert.equal(input, models.length);
  assert.equal(Object.keys(byModel).length, 64);
  assert.equal(byModel.__proto__.input, 2);
  assert.equal(byModel.constructor.output, 1);
  assert.equal(Object.hasOwn(Object.prototype, 'input'), false);
});
