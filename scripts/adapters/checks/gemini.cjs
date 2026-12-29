#!/usr/bin/env node

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
require('../../tests/support/adapter-fixture-env.cjs');
const { withTempDir } = require('./helpers.cjs');

function run() {
  withTempDir('cv-gemini-fixture-', root => {
    process.env.HOME = process.env.USERPROFILE = root;
    const chats = path.join(root, '.gemini', 'tmp', 'sample-project', 'chats');
    const fixtures = path.join(__dirname, '..', 'fixtures', 'gemini');
    fs.mkdirSync(chats, { recursive: true });
    for (const file of fs.readdirSync(fixtures).filter(name => /\.jsonl?$/.test(name))) {
      fs.copyFileSync(path.join(fixtures, file), path.join(chats, file));
    }

    const { GeminiAdapter } = require('../../../claudeville/adapters/gemini');
    const sessions = new GeminiAdapter().getActiveSessions(60_000);
    const legacy = sessions.find(session => session.sourceSessionId === 'legacy');
    const current = sessions.find(session => session.sourceSessionId === 'current');
    assert.ok(legacy && current);
    assert.deepEqual([legacy.lastTool, legacy.lastMessage, legacy.tokenUsage.totalInput], ['read_file', 'Reviewed', 30]);
    // Rewind removes the discarded usage, then a patch resolves the first question.
    assert.deepEqual([current.lastMessage, current.tokenUsage.totalInput, current.tokenUsage.totalOutput], ['Confirmed', 50, 11]);
    assert.deepEqual([current.pendingTool, current.waitReason], ['exit_plan_mode', 'plan_review']);
  });
}

if (require.main === module) run();

module.exports = { name: 'gemini', run };
