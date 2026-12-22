import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import test from 'node:test';
import { makeTempDir } from './support/tmp.mjs';
import './support/adapter-fixture-env.cjs';

// The thread databases are looked up under HOME.
const home = makeTempDir('cv-resume-command-');
process.env.HOME = process.env.USERPROFILE = home;
test.after(() => fs.rmSync(home, { recursive: true, force: true }));

const require = createRequire(import.meta.url);
const { resumeCommand } = require('../../claudeville/adapters/lib/resumeCommand.js');
const ID = '0199aaaa-0000-7000-8000-000000000001';

test('each CLI gets its own resume syntax, from the session folder', () => {
  assert.equal(resumeCommand('claude', ID, '/srv/app'), `cd '/srv/app' && claude --resume ${ID}`);
  assert.equal(resumeCommand('codex', ID, '/srv/app'), `cd '/srv/app' && codex resume ${ID}`);
  assert.equal(resumeCommand('antigravity', ID), `agy --conversation ${ID}`);
  assert.equal(resumeCommand('grok', ID), `grok --resume ${ID}`);
  assert.equal(resumeCommand('omp', ID), `omp --resume=${ID}`);
  assert.equal(resumeCommand('opencode', 'ses_1a2B'), 'opencode --session ses_1a2B');
  for (const provider of ['gemini', 'kimi', 'deepseek', 'zai', 'git']) assert.equal(resumeCommand(provider, ID), null);
});

test('a hostile folder or id cannot leave its argument', () => {
  const folder = `${home}/it's $(touch pwned) \`x\` "q"; echo`;
  fs.mkdirSync(folder, { recursive: true });
  const command = resumeCommand('claude', ID, folder);
  const run = execFileSync('/bin/sh', ['-c', `claude() { pwd; printf '%s|' "$@"; }; ${command}`], { cwd: home, encoding: 'utf8' });
  assert.equal(run, `${folder}\n--resume|${ID}|`);

  for (const id of ['', null, '-x', 'a b', 'a;b', '$(x)', 'a/b', 'a\nb', 'x'.repeat(200)]) assert.equal(resumeCommand('claude', id), null);
  assert.equal(resumeCommand('claude', ID, '/srv/a\nb'), null);
});
