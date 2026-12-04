import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import test from 'node:test';
import { makeTempDir } from './support/tmp.mjs';

const require = createRequire(import.meta.url);

test('Gemini skips oversized JSON, caches the rejection, and reads the file again when it shrinks', (t) => {
  const home = makeTempDir('cv-gemini-size-');
  const savedHome = process.env.HOME;
  const savedUserProfile = process.env.USERPROFILE;
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  t.after(() => {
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
