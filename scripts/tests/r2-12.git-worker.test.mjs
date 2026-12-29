import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { makeOwnedTempDir } from './support/tmp.mjs';
import {
  buildRepos,
  commitFile,
  enrichWithGitWorker,
  git,
  isolateGitConfig,
  session,
  waitForGitWorker,
} from './support/harbor-ingest.mjs';

const require = createRequire(import.meta.url);
const REPO_ROOT = path.resolve(fileURLToPath(new URL('../..', import.meta.url)));
const GIT_EVENTS_PATH = path.join(REPO_ROOT, 'claudeville', 'adapters', 'gitEvents.js');

test('the Git events façade and helpers load without circular requires', () => {
  const lib = path.join(path.dirname(GIT_EVENTS_PATH), 'lib');
  const files = [GIT_EVENTS_PATH, ...fs.readdirSync(lib)
    .filter((name) => /^git.*\.js$/.test(name))
    .map((name) => path.join(lib, name))];
  const visited = new Set();

  function visit(module, parents = []) {
    if (parents.includes(module)) {
      const cycle = [...parents.slice(parents.indexOf(module)), module]
        .map(({ filename }) => path.relative(REPO_ROOT, filename));
      assert.fail(cycle.join(' -> '));
    }
    if (visited.has(module)) return;
    visited.add(module);
    for (const child of module.children) visit(child, [...parents, module]);
  }

  for (const file of files) require(file);
  for (const file of files) visit(require.cache[require.resolve(file)]);
});

function makeTempDir(t, label) {
  return makeOwnedTempDir(t, `claudeville-${label}-`);
}

function writeFakeGit(directory) {
  const fakeGit = path.join(directory, 'git');
  fs.writeFileSync(fakeGit, `#!${process.execPath}
const args = process.argv.slice(2).join(' ');
if (process.env.FAKE_GIT_MODE === 'hang') {
  setTimeout(() => {}, 2000);
} else if (args.includes('for-each-ref')) {
  if (args.includes('upstream:track')) process.exit(1);
  if (process.env.FAKE_GIT_MODE === 'large') process.stdout.write(' '.repeat(300 * 1024));
  const now = String(Math.floor(Date.now() / 1000));
  const nul = String.fromCharCode(0);
  process.stdout.write(['refs/heads/main', 'a'.repeat(40), 'origin/main', now, ''].join(nul) + '\\n'
    + ['refs/remotes/origin/main', 'b'.repeat(40), '', now, ''].join(nul) + '\\n');
} else if (args.includes('diff --raw') && process.env.FAKE_GIT_MODE === 'large') {
  process.stdout.write('x'.repeat(5 * 1024 * 1024));
} else if (args.includes('diff --raw') && process.env.FAKE_GIT_MODE === 'slow') {
  setTimeout(() => {}, 2000);
} else if (args.includes('diff --raw') && process.env.FAKE_GIT_MODE === 'recovered') {
  process.exitCode = 0;
} else if (args.includes('--cherry-mark') && process.env.FAKE_GIT_MODE === 'recovered') {
  process.stdout.write('=' + 'a'.repeat(40));
} else if (args.includes('log ')) {
  const unit = String.fromCharCode(31);
  process.stdout.write(['a'.repeat(40), '1700000000', 'refs/heads/main', 'Fixture', 'fixture@example.com', 'cached commit', ''].join(unit) + String.fromCharCode(30) + '\\n');
} else {
  process.exitCode = 1;
}
`);
  fs.chmodSync(fakeGit, 0o755);
  return fakeGit;
}

function runWorkerChild(t, mode, { fakeGit, projectCount = 1 } = {}) {
  const childScript = `
const git = require(${JSON.stringify(GIT_EVENTS_PATH)});
const mode = process.argv[1];
const projects = JSON.parse(process.argv[2]);
git.configureGitEnrichmentWorker({ enabled: true });
if (mode === 'queue') {
  for (const project of projects) git.requestGitWorkerRefresh(project, { reason: 'load' });
  console.log(JSON.stringify({ phase: 'queued', stats: git.getGitWorkerPerfStats() }));
  const deadline = Date.now() + 5000;
  const waitForDrain = () => {
    const stats = git.getGitWorkerPerfStats();
    if ((stats.queueDepth || stats.activeJobs) && Date.now() < deadline) {
      return setTimeout(waitForDrain, 10);
    }
    git.shutdownGitEnrichmentWorker();
    console.log(JSON.stringify({ phase: 'settled', stats }));
  };
  waitForDrain();
} else if (mode === 'coalesce') {
  for (let index = 0; index < 8; index += 1) {
    git.requestGitWorkerRefresh(projects[0], { reason: 'duplicate' });
  }
  const stats = git.getGitWorkerPerfStats();
  git.shutdownGitEnrichmentWorker();
  console.log(JSON.stringify({ phase: 'coalesced', stats }));
} else if (mode === 'timeout') {
  process.env.FAKE_GIT_MODE = 'hang';
  git.requestGitWorkerRefresh(projects[0], { reason: 'hung-command' });
  setTimeout(() => {
    const stats = git.getGitEnrichmentPerfStats();
    git.shutdownGitEnrichmentWorker();
    console.log(JSON.stringify({ phase: 'timeout', stats }));
  }, 250);
} else if (mode === 'large' || mode === 'slow') {
  process.env.FAKE_GIT_MODE = mode;
  const session = { project: projects[0], gitEvents: [] };
  git.inferUnpushedGitEventsForSessions([session]);
  const failOnTimeout = (stage) => {
    git.shutdownGitEnrichmentWorker();
    console.error('timed out waiting for ' + stage);
    process.exit(1);
  };
  const pollDeadline = Date.now() + 5000;
  const poll = () => {
    if (git.getGitWorkerPerfStats().activeJobs) {
      if (Date.now() >= pollDeadline) return failOnTimeout(mode + ' activeJobs');
      return setTimeout(poll, 10);
    }
    const events = git.inferUnpushedGitEventsForSessions([session])[0].gitEvents;
    const stats = git.getGitEnrichmentPerfStats();
    process.env.FAKE_GIT_MODE = 'recovered';
    git.requestGitWorkerRefresh(projects[0], { force: true });
    const recoveredDeadline = Date.now() + 5000;
    const recovered = () => {
      if (git.getGitWorkerPerfStats().activeJobs) {
        if (Date.now() >= recoveredDeadline) return failOnTimeout(mode + ' recovery');
        return setTimeout(recovered, 10);
      }
      const after = git.inferUnpushedGitEventsForSessions([session])[0].gitEvents;
      git.shutdownGitEnrichmentWorker();
      console.log(JSON.stringify({ events, stats, after }));
    };
    recovered();
  };
  poll();
} else if (mode === 'stale') {
  process.env.FAKE_GIT_MODE = 'good';
  const session = { project: projects[0], gitEvents: [] };
  git.inferUnpushedGitEventsForSessions([session]);
  const refreshDeadline = Date.now() + 5000;
  const waitForRefresh = () => {
    if (git.getGitWorkerPerfStats().refreshes < 1) {
      if (Date.now() >= refreshDeadline) {
        git.shutdownGitEnrichmentWorker();
        console.error('timed out waiting for initial refresh');
        process.exit(1);
      }
      return setTimeout(waitForRefresh, 10);
    }
    const warm = git.inferUnpushedGitEventsForSessions([session]);
    process.env.FAKE_GIT_MODE = 'hang';
    git.invalidateGitStatusCaches({ project: projects[0] });
    const stale = git.inferUnpushedGitEventsForSessions([session]);
    const immediate = { warmEvents: warm[0].gitEvents.length, staleEvents: stale[0].gitEvents.length };
    setTimeout(() => {
      const stats = git.getGitEnrichmentPerfStats();
      git.shutdownGitEnrichmentWorker();
      console.log(JSON.stringify({ phase: 'stale', immediate, stats }));
    }, 500);
  };
  waitForRefresh();
}
`;
  // Each project is a directory with a minimal git dir so repository
  // identity resolves without a subprocess.
  const projectRoot = makeTempDir(t, 'git-worker-projects');
  const projects = Array.from({ length: projectCount }, (_, index) => {
    const project = path.join(projectRoot, `project-${index}`);
    fs.mkdirSync(path.join(project, '.git'), { recursive: true });
    fs.writeFileSync(path.join(project, '.git', 'HEAD'), 'ref: refs/heads/main\n');
    return project;
  });
  const result = spawnSync(process.execPath, ['-e', childScript, mode, JSON.stringify(projects)], {
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      PATH: `${path.dirname(fakeGit)}:${process.env.PATH || ''}`,
      CLAUDEVILLE_GIT_WORKER_CONCURRENCY: '2',
      CLAUDEVILLE_GIT_WORKER_QUEUE_DEPTH: '3',
      CLAUDEVILLE_GIT_WORKER_TIMEOUT_MS: mode === 'timeout' ? '50' : mode === 'stale' ? '250' : '1000',
      CLAUDEVILLE_GIT_WORKER_RETRY_BASE_MS: '5000',
      FAKE_GIT_MODE: 'good',
    },
    encoding: 'utf8',
    maxBuffer: 1024 * 1024,
    timeout: 15_000,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const lines = result.stdout.trim().split('\n').filter(Boolean);
  return JSON.parse(lines.at(-1));
}

test('the worker coalesces duplicate repositories and sheds beyond its bounded queue', (t) => {
  const fakeDirectory = makeTempDir(t, 'git-worker-queue');
  const fakeGit = writeFakeGit(fakeDirectory);
  const coalesced = runWorkerChild(t, 'coalesce', { fakeGit });
  assert.equal(coalesced.phase, 'coalesced');
  assert.equal(coalesced.stats.queueDepth, 0);
  assert.equal(coalesced.stats.activeJobs, 1);
  assert.ok(coalesced.stats.coalescedRequests >= 7);

  const queued = runWorkerChild(t, 'queue', { fakeGit, projectCount: 20 });
  assert.equal(queued.phase, 'settled');
  assert.ok(queued.stats.maxQueueDepthObserved <= queued.stats.maxQueueDepth);
  assert.ok(queued.stats.shedCount > 0);
  assert.equal(queued.stats.queueDepth, 0);
  assert.equal(queued.stats.activeJobs, 0);
});

test('a timed-out Git child releases the worker slot and records the timeout', (t) => {
  const fakeDirectory = makeTempDir(t, 'git-worker-timeout');
  const fakeGit = writeFakeGit(fakeDirectory);
  const result = runWorkerChild(t, 'timeout', { fakeGit });
  assert.equal(result.phase, 'timeout');
  assert.equal(result.stats.worker.activeJobs, 0);
  assert.equal(result.stats.worker.activeSubprocesses, 0);
  assert.ok(result.stats.gitCommandTimeouts >= 1);
  assert.ok(result.stats.worker.failures >= 1);
});

test('a failed refresh serves the last-good snapshot without breaking enrichment', (t) => {
  const fakeDirectory = makeTempDir(t, 'git-worker-stale');
  const fakeGit = writeFakeGit(fakeDirectory);
  const result = runWorkerChild(t, 'stale', { fakeGit });
  assert.equal(result.phase, 'stale');
  assert.equal(result.immediate.warmEvents, 1);
  assert.equal(result.immediate.staleEvents, 1);
  assert.ok(result.stats.worker.failures >= 1);
  assert.equal(result.stats.worker.queueDepth, 0);
});

test('the exported worker limits are visible in Git enrichment diagnostics', () => {
  const git = require(GIT_EVENTS_PATH);
  const worker = git.getGitWorkerPerfStats();
  assert.equal(worker.maxConcurrency, 2);
  assert.equal(worker.maxQueueDepth, 32);
  assert.equal(worker.timeoutMs, 750);
});

test('large listings survive an overflowing or timed-out optional landing diff', (t) => {
  const fakeGit = writeFakeGit(makeTempDir(t, 'git-worker-large'));
  for (const mode of ['large', 'slow']) {
    const { events, stats, after } = runWorkerChild(t, mode, { fakeGit });
    assert.ok(!after.some(event => event.type === 'commit'), 'the next scan retries unchanged refs and finds the equivalent commit');
    assert.equal(events[0]?.label, 'cached commit');
    assert.equal(stats.worker.failures, 0);
    assert.ok(stats.gitCommandErrors > 0);
    if (mode === 'slow') assert.ok(stats.gitCommandTimeouts > 0);
  }
});

test('async worker harness verifies signed commits with log.showSignature=true and reftable signatures', async (t) => {
  isolateGitConfig(t);
  const repos = buildRepos(t);
  // Simulate user gitconfig enabling log.showSignature=true
  fs.appendFileSync(process.env.GIT_CONFIG_GLOBAL, '\n[log]\n\tshowSignature = true\n');
  const sha = commitFile(repos.main, 'signed-sim.txt', 'commit under showSignature');

  const gitEvents = require(GIT_EVENTS_PATH);
  gitEvents.configureGitEnrichmentWorker({ enabled: true });
  t.after(() => gitEvents.shutdownGitEnrichmentWorker());

  const [enriched] = await enrichWithGitWorker(gitEvents, [session(repos.main)], { projects: [repos.main] });
  const found = enriched.gitEvents.find(event => event.type === 'commit' && event.sha === sha);
  assert.ok(found, 'worker parses commit even when log.showSignature=true is configured');

  // Reftable repo: ignore `.invalid` HEAD stub and reflect reftable/tables.list changes in signatures
  const reftableDir = makeTempDir(t, 'git-reftable');
  fs.mkdirSync(path.join(reftableDir, '.git', 'reftable'), { recursive: true });
  fs.writeFileSync(path.join(reftableDir, '.git', 'HEAD'), 'ref: refs/heads/.invalid\n');
  const tablesList = path.join(reftableDir, '.git', 'reftable', 'tables.list');
  fs.writeFileSync(tablesList, '0x0001-0x0001.ref\n');

  const { createGitRepoIdentity } = require('../../claudeville/adapters/lib/gitRepoIdentity.js');
  const repoId = createGitRepoIdentity();
  assert.equal(repoId.readHeadState(path.join(reftableDir, '.git')), null, '.invalid HEAD stub ignored');
  const identity = repoId.resolveRepoIdentity(reftableDir);
  assert.ok(identity);
  const sig1 = repoId.repoStateSignature(identity);
  const projSig1 = repoId.projectGitStateSignature(reftableDir);
  assert.match(sig1, /reftable\/tables\.list/);
  assert.match(projSig1, /reftable\/tables\.list/);

  fs.writeFileSync(tablesList, '0x0001-0x0001.ref\n0x0002-0x0002.ref\n');
  const future = new Date(Date.now() + 2000);
  fs.utimesSync(tablesList, future, future);
  const sig2 = repoId.repoStateSignature(identity);
  const projSig2 = repoId.projectGitStateSignature(reftableDir);
  assert.notEqual(sig2, sig1, 'repoStateSignature tracks reftable/tables.list');
  assert.notEqual(projSig2, projSig1, 'projectGitStateSignature tracks reftable/tables.list');
});

test('worker stages mid-scan ref changes without publishing stale completions', async (t) => {
  const dir = makeTempDir(t, 'git-worker-stale-stage');
  const repo = path.join(dir, 'repo');
  fs.mkdirSync(path.join(repo, '.git', 'refs', 'heads'), { recursive: true });
  fs.writeFileSync(path.join(repo, '.git', 'HEAD'), 'ref: refs/heads/main\n');
  fs.writeFileSync(path.join(repo, '.git', 'refs', 'heads', 'main'), `${'a'.repeat(40)}\n`);

  // Fake git that mutates HEAD during the first `log` call so startSignature !== endSignature
  const fakeGit = path.join(dir, 'git');
  const flagFile = path.join(dir, 'mutated');
  fs.writeFileSync(fakeGit, `#!${process.execPath}
const fs = require('fs');
const path = require('path');
const args = process.argv.slice(2).join(' ');
const nul = String.fromCharCode(0);
const unit = String.fromCharCode(31);
const rs = String.fromCharCode(30);
const mutated = fs.existsSync(${JSON.stringify(flagFile)});
if (args.includes('for-each-ref')) {
  const now = String(Math.floor(Date.now() / 1000));
  const sha = mutated ? 'b'.repeat(40) : 'a'.repeat(40);
  process.stdout.write(['refs/heads/main', sha, 'origin/main', now, ''].join(nul) + '\\n'
    + ['refs/remotes/origin/main', '0'.repeat(40), '', now, ''].join(nul) + '\\n');
} else if (args.includes(' log ')) {
  if (!mutated) {
    fs.writeFileSync(${JSON.stringify(flagFile)}, '1');
    fs.writeFileSync(${JSON.stringify(path.join(repo, '.git', 'HEAD'))}, 'ref: refs/heads/feature\\n');
    process.stdout.write(['a'.repeat(40), '1700000000', '', 'Fixture', 'f@e.com', 'stale commit', ''].join(unit) + rs + '\\n');
  } else {
    process.stdout.write(['b'.repeat(40), '1700000001', '', 'Fixture', 'f@e.com', 'fresh commit', ''].join(unit) + rs + '\\n');
  }
} else {
  process.exitCode = 1;
}
`);
  fs.chmodSync(fakeGit, 0o755);

  const childScript = `
const git = require(${JSON.stringify(GIT_EVENTS_PATH)});
const repo = process.argv[1];
const publications = [];
git.configureGitEnrichmentWorker({
  enabled: true,
  onDataReady: (info) => {
    const [row] = git.inferUnpushedGitEventsForSessions([{ project: repo, gitEvents: [] }]);
    publications.push({ reason: info.reason, labels: row.gitEvents.map(e => e.label) });
  },
});
git.inferUnpushedGitEventsForSessions([{ project: repo, gitEvents: [] }]);
const deadline = Date.now() + 5000;
const poll = () => {
  const stats = git.getGitWorkerPerfStats();
  if (stats.refreshes >= 1 && stats.activeJobs === 0 && stats.queueDepth === 0) {
    git.shutdownGitEnrichmentWorker();
    console.log(JSON.stringify({ publications, stats }));
    return;
  }
  if (Date.now() >= deadline) {
    git.shutdownGitEnrichmentWorker();
    process.exit(1);
  }
  setTimeout(poll, 10);
};
poll();
`;
  const result = spawnSync(process.execPath, ['-e', childScript, repo], {
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      PATH: `${dir}:${process.env.PATH || ''}`,
      CLAUDEVILLE_GIT_WORKER_MIN_RESCAN_MS: '0',
    },
    encoding: 'utf8',
    timeout: 10_000,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const { publications, stats } = JSON.parse(result.stdout.trim().split('\n').at(-1));
  assert.ok(stats.staleCompletions >= 1, 'mid-scan ref change recorded as stale completion');
  assert.equal(publications.length, 1, 'stale completion never published');
  assert.deepEqual(publications[0].labels, ['fresh commit']);
});

test('required-step exit-128 failure triggers retry backoff, preserves snapshot.at, and stops refused-repo loops', async (t) => {
  isolateGitConfig(t);
  const repos = buildRepos(t);
  const sha = commitFile(repos.main, 'before-corrupt.txt', 'before corrupt');

  const childScript = `
const fs = require('fs');
const path = require('path');
const git = require(${JSON.stringify(GIT_EVENTS_PATH)});
const repo = process.argv[1];
const observedSha = process.argv[2];
let publishes = 0;
git.configureGitEnrichmentWorker({
  enabled: true,
  onDataReady: () => { publishes++; },
});
const sess = {
  project: repo,
  gitEvents: [{ id: 'obs-1', type: 'commit', sha: 'deadbeef1234567890abcdef1234567890abcdef', repoRoot: repo, project: repo, observed: true, success: true }],
};
git.inferUnpushedGitEventsForSessions([sess]);
const wait = (pred, cb) => {
  const deadline = Date.now() + 5000;
  const tick = () => {
    if (pred()) return cb();
    if (Date.now() >= deadline) { git.shutdownGitEnrichmentWorker(); process.exit(1); }
    setTimeout(tick, 10);
  };
  tick();
};
wait(() => {
  const s = git.getGitWorkerPerfStats();
  return s.refreshes >= 1 && s.activeJobs === 0 && s.queueDepth === 0;
}, () => {
  const publishesAfterGood = publishes;
  const ageBefore = git.getGitWorkerPerfStats().maxStaleAgeMs;
  // Corrupt .git/config to trigger exit-128 on required for-each-ref
  fs.writeFileSync(path.join(repo, '.git', 'config'), '[core\\n\\tbroken');
  git.invalidateGitStatusCaches({ project: repo });
  setTimeout(() => {
    git.inferUnpushedGitEventsForSessions([sess]);
    wait(() => {
      const s = git.getGitWorkerPerfStats();
      return s.failures >= 1 && s.activeJobs === 0 && s.queueDepth === 0;
    }, () => {
      // Poll again immediately with the pending SHA: must not re-broadcast or loop
      git.inferUnpushedGitEventsForSessions([sess]);
      const stats = git.getGitWorkerPerfStats();
      git.shutdownGitEnrichmentWorker();
      console.log(JSON.stringify({
        publishesAfterGood,
        publishesAfterFail: publishes,
        ageBefore,
        ageAfter: stats.maxStaleAgeMs,
        failures: stats.failures,
        refreshes: stats.refreshes,
      }));
    });
  }, 60);
});
`;
  const result = spawnSync(process.execPath, ['-e', childScript, repos.main, sha], {
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      CLAUDEVILLE_GIT_WORKER_MIN_RESCAN_MS: '0',
      CLAUDEVILLE_GIT_WORKER_RETRY_BASE_MS: '5000',
    },
    encoding: 'utf8',
    timeout: 15_000,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const out = JSON.parse(result.stdout.trim().split('\n').at(-1));
  assert.ok(out.failures >= 1, 'exit-128 required step recorded as worker failure');
  assert.equal(out.publishesAfterFail, out.publishesAfterGood, 'failed scan does not broadcast loop');
  assert.ok(out.ageAfter >= out.ageBefore + 40, 'failed scan preserves prior snapshot.at instead of renewing freshness');

  // Exercise waitForGitWorker directly in-process as well
  const gitEvents = require(GIT_EVENTS_PATH);
  gitEvents.configureGitEnrichmentWorker({ enabled: true });
  t.after(() => gitEvents.shutdownGitEnrichmentWorker());
  const idleStats = await waitForGitWorker(gitEvents);
  assert.equal(idleStats.activeJobs, 0);
});
