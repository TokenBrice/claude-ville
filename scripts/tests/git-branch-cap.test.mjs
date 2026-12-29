// The 24-branch scan cap counts only branches that hold unpushed commits.
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { createRequire } from 'node:module';
import { makeOwnedTempDir } from './support/tmp.mjs';
import { commitFile, git, isolateGitConfig, session } from './support/harbor-ingest.mjs';

isolateGitConfig(test);
const require = createRequire(import.meta.url);
const GIT_EVENTS = require.resolve('../../claudeville/adapters/gitEvents.js');

function repoWithRemote(t) {
  const root = makeOwnedTempDir(t, 'cv-branch-cap-');
  const main = path.join(root, 'main');
  git(root, 'init', '-q', '--bare', '-b', 'main', 'remote.git');
  git(root, 'clone', '-q', path.join(root, 'remote.git'), 'main');
  git(main, 'checkout', '-q', '-B', 'main');
  commitFile(main, 'seed.txt', 'seed');
  git(main, 'push', '-q', '-u', 'origin', 'main');
  return main;
}

function scan(main) {
  delete require.cache[GIT_EVENTS];
  const g = require(GIT_EVENTS);
  const [result] = g.inferUnpushedGitEventsForSessions([session(main, [], 'cap')]);
  return { commits: (result.gitEvents || []).filter(event => event.type === 'commit'), stats: g.getGitEnrichmentPerfStats() };
}

// Commit dates one second apart, so "most recent" is not a tie.
function at(t, seconds) {
  process.env.GIT_COMMITTER_DATE = new Date(Date.now() - 3_600_000 + seconds * 1000).toISOString();
  t.after(() => delete process.env.GIT_COMMITTER_DATE);
}

test('24 newer merged branches do not hide an older unpushed one', (t) => {
  const main = repoWithRemote(t);
  git(main, 'checkout', '-q', '-b', 'forgotten');
  const unpushed = [1, 2, 3].map(n => (at(t, n), commitFile(main, `f${n}.txt`, `forgotten ${n}`)));
  git(main, 'checkout', '-q', 'main');
  // Merged: each tip is inside origin/main without being its tip.
  for (let n = 0; n < 24; n += 1) {
    at(t, 10 + n);
    commitFile(main, `m${n}.txt`, `merged ${n}`);
    git(main, 'branch', `merged-${n}`);
  }
  at(t, 100);
  commitFile(main, 'tip.txt', 'tip');
  git(main, 'push', '-q');

  const { commits, stats } = scan(main);
  assert.deepEqual(commits.map(event => event.sha).sort(), unpushed.sort());
  assert.equal(stats.truncatedBranches, 0);
});

test('unpushed branches past the cap are counted as truncated', (t) => {
  const main = repoWithRemote(t);
  for (let n = 0; n < 26; n += 1) {
    at(t, n);
    git(main, 'checkout', '-q', '-b', `work-${n}`, 'main');
    commitFile(main, `w${n}.txt`, `work ${n}`);
  }
  git(main, 'checkout', '-q', 'main');

  const { commits, stats } = scan(main);
  assert.equal(commits.length, 24);
  assert.equal(stats.truncatedBranches, 2);
});
