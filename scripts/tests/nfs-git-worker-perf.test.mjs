import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { buildRepos, commitFile, git, isolateGitConfig, session } from './support/harbor-ingest.mjs';
import { makeTempDir } from './support/tmp.mjs';

// Steady-state cost of git enrichment with many sessions per repository: a
// rescan that finds nothing new changes nothing, repository events exist once,
// shared refs are signed once, and a roster reorder reuses the encoded wire.

isolateGitConfig(test);
const require = createRequire(import.meta.url);
const GIT_EVENTS = require.resolve('../../claudeville/adapters/gitEvents.js');
const { createGitWireCodec } = require('../../claudeville/adapters/lib/gitWireCodec.js');
const { createGitRepoIdentity } = require('../../claudeville/adapters/lib/gitRepoIdentity.js');

function freshGit(env = {}) {
  const saved = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
  Object.assign(process.env, env);
  try {
    delete require.cache[GIT_EVENTS];
    return require(GIT_EVENTS);
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

const enrich = (g, sessions) => g.inferUnpushedGitEventsForSessions(sessions);
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const isDeepFrozen = (value) => !value || typeof value !== 'object'
  || (Object.isFrozen(value) && Object.values(value).every(isDeepFrozen));

async function until(condition, message) {
  for (let attempt = 0; attempt < 400; attempt++) {
    if (condition()) return;
    await wait(10);
  }
  assert.fail(message);
}

const observedCommit = (g, project, sha, subject, ts, sourceId = subject) => g.parseGitEventsFromCommand(
  `git commit -m "${subject}"`,
  {
    provider: 'claude', sessionId: 'observer', sourceId, project, ts, success: true, exitCode: 0,
    output: `[main ${sha.slice(0, 7)}] ${subject}\n`,
  },
)[0];

// ─── Shared repository events ───────────────────────────────────────

test('sessions of one repository share its frozen events by reference', (t) => {
  const repos = buildRepos(t);
  const g = freshGit();
  const first = commitFile(repos.main, 'a.txt', 'first shared');
  commitFile(repos.main, 'b.txt', 'second shared');
  const observed = observedCommit(g, repos.main, first, 'first shared', Date.now() - 20_000);
  const sessions = [
    session(repos.main, [], 'root'),
    session(repos.subdir, [], 'subdir'),
    session(repos.worktree, [], 'worktree'),
    session(repos.main, [observed], 'observer'),
  ];
  const [root, subdir, worktree, observer] = enrich(g, sessions);

  assert.deepEqual(root.gitEvents.map((event) => event.label), ['first shared', 'second shared']);
  assert.ok(isDeepFrozen(root.gitEvents), 'the list, its events and their nested values are frozen');
  assert.equal(subdir.gitEvents, root.gitEvents);
  assert.equal(worktree.gitEvents, root.gitEvents);

  // Only the session-observed event is merged: it comes first, absorbs its
  // scanned twin, and the rest of the repository stays shared.
  assert.deepEqual(observer.gitEvents.map((event) => event.id), [observed.id, root.gitEvents[1].id]);
  assert.equal(observer.gitEvents[0].sha, first);
  assert.equal(observer.gitEvents[0].attribution, 'observed');
  assert.equal(observer.gitEvents[1], root.gitEvents[1]);

  // Unchanged polls return the same objects, the merged one included.
  const again = enrich(g, sessions);
  assert.equal(again[0].gitEvents, root.gitEvents);
  again[3].gitEvents.forEach((event, index) => assert.equal(event, observer.gitEvents[index]));
  assert.ok(!Object.isFrozen(observed), 'the adapter keeps its own event');
});

test('a session touching two repositories lists both, each event still shared', (t) => {
  const repos = buildRepos(t);
  const g = freshGit();
  commitFile(repos.main, 'a.txt', 'in main');
  const sha = commitFile(repos.other, 'b.txt', 'in other');
  const observed = observedCommit(g, repos.other, sha, 'in other', Date.now() - 20_000);
  const [both, main] = enrich(g, [session(repos.main, [observed], 'both'), session(repos.main, [], 'main')]);
  assert.deepEqual(both.gitEvents.map((event) => event.label), ['in other', 'in main']);
  assert.equal(both.gitEvents[1], main.gitEvents[0]);
});

// ─── Fingerprint ────────────────────────────────────────────────────

test('a no-op rescan keeps the published events and their stamp', (t) => {
  const repos = buildRepos(t);
  const g = freshGit();
  commitFile(repos.main, 'a.txt', 'steady');
  const sessions = [session(repos.main)];
  const [before] = enrich(g, sessions);
  const commands = g.getGitEnrichmentPerfStats().gitCommandCount;
  for (let index = 0; index < 3; index++) {
    g.invalidateGitStatusCaches({ project: repos.main });
    assert.equal(enrich(g, sessions)[0].gitEvents, before.gitEvents);
  }
  assert.ok(g.getGitEnrichmentPerfStats().gitCommandCount >= commands + 3, 'the repository was rescanned');

  commitFile(repos.main, 'b.txt', 'news');
  const [after] = enrich(g, sessions);
  assert.equal(after.gitEvents.length, 2);
  assert.ok(after.gitEvents[0].scanSeq > before.gitEvents[0].scanSeq, 'a change stamps every event again');
});

test('the worker publishes a no-op rescan only when it settles a newer observation', async (t) => {
  const repos = buildRepos(t);
  const g = freshGit({ CLAUDEVILLE_GIT_WORKER_MIN_RESCAN_MS: '0', CLAUDEVILLE_GIT_WORKER_TIMEOUT_MS: '10000' });
  const sha = commitFile(repos.main, 'a.txt', 'watched');
  // Older than any scan, even with the five-second grace of the harbor rules.
  const old = observedCommit(g, repos.main, sha, 'watched', Date.now() - 60_000);
  let published = 0;
  g.configureGitEnrichmentWorker({ enabled: true, onDataReady: () => { published++; } });
  t.after(() => g.shutdownGitEnrichmentWorker());
  const settle = async (sessions, { rescan = true } = {}) => {
    if (rescan) g.invalidateGitStatusCaches({ project: repos.main });
    const refreshes = g.getGitWorkerPerfStats().refreshes;
    enrich(g, sessions);
    await until(() => {
      const stats = g.getGitWorkerPerfStats();
      return stats.refreshes > refreshes && !stats.activeJobs && !stats.queueDepth;
    }, 'the worker never settled');
    return enrich(g, sessions)[0].gitEvents;
  };

  const first = await settle([session(repos.main, [old])], { rescan: false });
  assert.equal(published, 1);
  for (let index = 0; index < 3; index++) {
    const events = await settle([session(repos.main, [old])]);
    assert.equal(events[0], first[0], 'a confirmed event stays the same object');
  }
  assert.equal(published, 1, 'three rescans that found nothing new published nothing');

  // A push observed after the published scan: only a later `scannedAt` tells
  // the harbor that the commit is still unpushed.
  await wait(5);
  const observedAt = Date.now();
  assert.ok(observedAt > first[0].scannedAt);
  const [push] = g.parseGitEventsFromCommand('git push origin main', {
    provider: 'claude', sessionId: 'observer', sourceId: 'push', project: repos.main, ts: observedAt,
    success: true, exitCode: 0, output: 'Everything up-to-date\n',
  });
  await wait(5);
  const settled = await settle([session(repos.main, [old, push])]);
  assert.equal(published, 2, 'the same content is published for the newer observation');
  assert.ok(settled[0].scannedAt > observedAt);
  assert.ok(settled[0].scanSeq > first[0].scanSeq);

  // Late-arriving push dated between the published scan and a later unchanged
  // scan: promoting the confirmed scan advances scannedAt without a new scan.
  await wait(5);
  const latePushAt = Date.now();
  await wait(10);
  // Rescan without the recent push so the unchanged scan holds the published wire stamp.
  const confirmed = await settle([session(repos.main, [old])]);
  assert.equal(confirmed[0].scannedAt, settled[0].scannedAt, 'unchanged scan holds wire stamp');
  const [latePush] = g.parseGitEventsFromCommand('git push origin main', {
    provider: 'claude', sessionId: 'observer', sourceId: 'late-push', project: repos.main, ts: latePushAt,
    success: true, exitCode: 0, output: 'Everything up-to-date\n',
  });
  const promoted = enrich(g, [session(repos.main, [old, latePush])])[0].gitEvents;
  const promotedCommit = promoted.find((event) => event.type === 'commit');
  assert.ok(promotedCommit.scannedAt > latePushAt, 'confirmed scan stamp promotes past late push');
  assert.ok(promotedCommit.scanSeq > settled[0].scanSeq);
});

test('a burst of invalidations costs one immediate and one trailing rescan', async (t) => {
  const repos = buildRepos(t);
  const g = freshGit({ CLAUDEVILLE_GIT_WORKER_MIN_RESCAN_MS: '400', CLAUDEVILLE_GIT_WORKER_TIMEOUT_MS: '10000' });
  commitFile(repos.main, 'a.txt', 'burst');
  g.configureGitEnrichmentWorker({ enabled: true });
  t.after(() => g.shutdownGitEnrichmentWorker());
  const sessions = [session(repos.main)];
  const stats = () => g.getGitWorkerPerfStats();
  const idle = () => !stats().activeJobs && !stats().queueDepth;
  enrich(g, sessions);
  await until(() => stats().refreshes === 1 && idle(), 'no initial scan');

  g.invalidateGitStatusCaches({ project: repos.main });
  enrich(g, sessions);
  await until(() => stats().refreshes === 2 && idle(), 'the first rescan starts at once');

  commitFile(repos.main, 'b.txt', 'late in the burst');
  for (let index = 0; index < 5; index++) {
    g.invalidateGitStatusCaches({ project: repos.main });
    enrich(g, sessions);
  }
  assert.equal(stats().activeJobs, 0, 'rescans within the interval wait');
  assert.equal(stats().deferredRescans, 1);
  // No further poll asks for it: the trailing rescan runs on its own.
  await until(() => stats().refreshes === 3 && idle(), 'no trailing rescan');
  await wait(450);
  assert.equal(stats().refreshes, 3);
  assert.deepEqual(enrich(g, sessions)[0].gitEvents.map((event) => event.label), ['burst', 'late in the burst']);
});

test('a lost landing probe is retried without reading the log again', (t) => {
  const repos = buildRepos(t);
  const directory = makeTempDir('claudeville-nfs-git-');
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const calls = path.join(directory, 'calls');
  const broken = path.join(directory, 'broken');
  const realGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
  fs.writeFileSync(path.join(directory, 'git'), `#!/bin/sh
subcmd=""
skip=0
for a in "$@"; do
  if [ "$skip" = 1 ]; then skip=0; continue; fi
  case "$a" in
    -C|-c|--git-dir|--work-tree) skip=1 ;;
    -*) ;;
    *) subcmd="$a"; break ;;
  esac
done
printf '%s\\n' "$subcmd" >> '${calls}'
if [ "$subcmd" = diff ] && [ -e '${broken}' ]; then exit 1; fi
exec '${realGit}' "$@"
`, { mode: 0o755 });
  const pathBefore = process.env.PATH;
  process.env.PATH = `${directory}${path.delimiter}${pathBefore}`;
  t.after(() => { process.env.PATH = pathBefore; });
  const rescan = (g) => {
    fs.writeFileSync(calls, '');
    g.invalidateGitStatusCaches({ project: repos.main });
    const [{ gitEvents }] = enrich(g, [session(repos.main)]);
    return { gitEvents, commands: fs.readFileSync(calls, 'utf8').trim().split('\n') };
  };

  // The branch's work is already on the remote default branch under another sha.
  git(repos.main, 'switch', '-q', '-c', 'topic');
  commitFile(repos.main, 'picked.txt', 'picked work');
  git(repos.other, 'fetch', '-q', repos.main, 'topic');
  git(repos.other, 'commit', '-q', '--allow-empty', '-m', 'unrelated');
  git(repos.other, 'cherry-pick', 'FETCH_HEAD');
  git(repos.other, 'push', '-q', 'origin', 'main');
  git(repos.main, 'fetch', '-q');

  fs.writeFileSync(broken, '');
  const g = freshGit();
  const cold = rescan(g);
  assert.ok(cold.commands.includes('log'));
  assert.deepEqual(cold.gitEvents.map((event) => event.label), ['picked work'], 'unknown equivalence keeps the commit');
  const retried = rescan(g);
  assert.deepEqual(retried.commands, ['for-each-ref', 'diff'], 'only the lost probe runs again');
  assert.equal(retried.gitEvents, cold.gitEvents);

  fs.unlinkSync(broken);
  const recovered = rescan(g);
  assert.ok(recovered.commands.includes('diff'));
  assert.ok(!recovered.gitEvents.some((event) => event.type === 'commit'), 'the recovered probe finds the equivalent commit');
  assert.ok(!rescan(g).commands.includes('diff'), 'a settled probe is not repeated');
});

// ─── Repository signatures ──────────────────────────────────────────

function countStats(match, fn) {
  const original = fs.statSync;
  let count = 0;
  fs.statSync = (target, ...rest) => {
    if (match(String(target))) count++;
    return original(target, ...rest);
  };
  try { return { value: fn(), count }; } finally { fs.statSync = original; }
}

test('worktrees of one repository walk its shared refs once per signing pass', (t) => {
  const repos = buildRepos(t);
  const worktrees = Array.from({ length: 6 }, (_, index) => {
    const worktree = path.join(repos.root, `wt-${index}`);
    git(repos.main, 'worktree', 'add', '-q', '-b', `lane-${index}`, worktree);
    return worktree;
  });
  const projects = [repos.main, repos.subdir, ...worktrees];
  const ref = path.join(repos.main, '.git', 'refs', 'heads', 'main');
  const shared = createGitRepoIdentity();
  const pass = () => countStats((file) => file === ref, () => projects.map((project) => shared.projectGitStateSignature(project)));

  const first = pass();
  assert.equal(first.count, 1);
  // The same strings as signing each project on its own.
  assert.deepEqual(first.value, projects.map((project) => createGitRepoIdentity().projectGitStateSignature(project)));
  assert.equal(new Set(first.value.slice(1)).size, projects.length - 1, 'each worktree keeps its own state');

  // Signing a project again starts a new pass, which reads fresh refs.
  git(repos.main, 'commit', '-q', '--allow-empty', '-m', 'moved');
  const second = pass();
  assert.equal(second.count, 1);
  second.value.forEach((signature, index) => assert.notEqual(signature, first.value[index]));
});

test('more than 256 active repositories keep their cached signatures', (t) => {
  const root = fs.realpathSync(makeTempDir('claudeville-nfs-signatures-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const { repoStateSignature, resolveRepoIdentity } = createGitRepoIdentity();
  const identities = Array.from({ length: 300 }, (_, index) => {
    const project = path.join(root, `repo-${index}`);
    fs.mkdirSync(path.join(project, '.git', 'refs', 'heads'), { recursive: true });
    fs.writeFileSync(path.join(project, '.git', 'HEAD'), 'ref: refs/heads/main\n');
    fs.writeFileSync(path.join(project, '.git', 'refs', 'heads', 'main'), 'a'.repeat(40));
    return resolveRepoIdentity(project);
  });
  const originalNow = Date.now;
  const now = originalNow();
  Date.now = () => now;
  t.after(() => { Date.now = originalNow; });
  const sign = () => countStats((file) => file.endsWith(`heads${path.sep}main`), () => identities.map(repoStateSignature));
  const cold = sign();
  assert.equal(cold.count, 300);
  const warm = sign();
  assert.equal(warm.count, 0);
  assert.deepEqual(warm.value, cold.value);
});

// ─── Wire codec ─────────────────────────────────────────────────────

const wireEvent = (id, extra = {}) => Object.freeze({ id, type: 'commit', project: '/w/repo', label: `label ${id}`, ...extra });
const row = (sessionId, gitEvents, extra = {}) => ({ sessionId, provider: 'claude', project: '/w/repo', gitEvents, ...extra });
const cold = (rows) => JSON.stringify(createGitWireCodec().compactGitEventsForWire(rows));

test('a reordered roster reuses the encoded table and each row keeps its references', () => {
  const compact = createGitWireCodec().compactGitEventsForWire;
  const shared = Object.freeze([wireEvent('a'), wireEvent('b'), wireEvent('c')]);
  const rows = [
    row('one', shared), row('two', shared), row('three', [wireEvent('own'), ...shared]),
    row('four', []), { sessionId: 'five', provider: 'codex' },
    // Two providers may use one session id.
    row('one', [wireEvent('d')], { provider: 'codex' }),
  ];
  const first = compact(rows);
  assert.equal(first.sessions[0].gitEvents, first.sessions[1].gitEvents, 'one shared list encodes once');
  const orders = [[1, 0, 2, 3, 4, 5], [5, 4, 3, 2, 1, 0], [2, 5, 0, 4, 1, 3]];
  for (const order of orders) {
    const reordered = order.map((index) => ({ ...rows[index], lastActivity: index }));
    const next = compact(reordered);
    assert.equal(next.gitEventsById, first.gitEventsById, `order ${order} reuses the table`);
    assert.equal(JSON.stringify(next), cold(reordered), `order ${order} matches a cold encoding`);
  }

  const edited = rows.map((entry, index) => (index === 3 ? { ...entry, gitEvents: [wireEvent('new')] } : entry));
  const changed = compact(edited);
  assert.notEqual(changed.gitEventsById, first.gitEventsById);
  assert.equal(JSON.stringify(changed), cold(edited));
});

test('distinct events under one id still follow encounter order across a reorder', () => {
  const variants = {
    'different content': [wireEvent('tie', { label: 'left' }), wireEvent('tie', { label: 'right' })],
    'different nested key order': [
      wireEvent('tie', { author: { name: 'A', email: 'a@example.test' } }),
      wireEvent('tie', { author: { email: 'a@example.test', name: 'A' } }),
    ],
  };
  for (const [name, [left, right]] of Object.entries(variants)) {
    const compact = createGitWireCodec().compactGitEventsForWire;
    const rows = [row('left', [left]), row('free', [wireEvent('x')]), row('right', [right])];
    const first = compact(rows);
    const harmless = [rows[1], rows[0], rows[2]];
    const moved = compact(harmless);
    assert.equal(moved.gitEventsById, first.gitEventsById, `${name}: only an untied row moved`);
    assert.equal(JSON.stringify(moved), cold(harmless), name);
    const swapped = [rows[2], rows[1], rows[0]];
    const reencoded = compact(swapped);
    assert.notEqual(reencoded.gitEventsById, first.gitEventsById, name);
    assert.equal(JSON.stringify(reencoded), cold(swapped), name);
  }
});
