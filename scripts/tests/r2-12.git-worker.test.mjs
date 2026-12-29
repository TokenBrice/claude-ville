import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { makeOwnedTempDir } from './support/tmp.mjs';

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
