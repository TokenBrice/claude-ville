import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { makeTempDir } from '../tests/support/tmp.mjs';
import { startIsolatedServer } from './support/isolated-server.mjs';
import { WsTestClient } from './support/ws-test-client.mjs';

const repoRoot = path.resolve(import.meta.dirname, '..', '..');
const tmpHome = makeTempDir('claudeville-watch-runtime-');
const project = path.join(tmpHome, 'work', 'demo');
const sessionId = 'runtime-fixture';
const projectDir = path.join(tmpHome, '.claude', 'projects', project.replace(/\//g, '-'));
const transcript = path.join(projectDir, `${sessionId}.jsonl`);
const largeSessionId = 'runtime-large-detail';
const largeTranscript = path.join(projectDir, `${largeSessionId}.jsonl`);
let server = null;
let wsClient = null;

function writeJsonLine(filePath, value) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.appendFileSync(filePath, `${JSON.stringify(value)}\n`);
}

function requestJson(port, pathname) {
  return new Promise((resolve, reject) => {
    const request = http.get({ hostname: '127.0.0.1', port, path: pathname }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { body += chunk; });
      res.on('end', () => {
        if (res.statusCode !== 200) return reject(new Error(`HTTP ${res.statusCode}: ${body}`));
        try {
          resolve(JSON.parse(body));
        } catch (err) {
          reject(err);
        }
      });
    });
    request.setTimeout(3000, () => request.destroy(new Error('request timeout')));
    request.on('error', reject);
  });
}

async function poll(check, { timeoutMs = 10_000, intervalMs = 100 } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      const value = await check();
      if (value) return value;
    } catch (err) {
      lastError = err;
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw lastError || new Error(`condition not met within ${timeoutMs}ms`);
}

function hasWatchResourceExhaustion(perf) {
  return (perf?.recentWatchFailures || []).some((failure) => (
    /\b(?:EMFILE|ENFILE|ENOSPC)\b/.test(String(failure?.message || ''))
  ));
}

try {
  fs.mkdirSync(project, { recursive: true });
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: project });
  fs.writeFileSync(path.join(project, 'README.md'), 'runtime fixture\n');
  execFileSync('git', ['-c', 'user.name=ClaudeVille Smoke', '-c', 'user.email=smoke@example.invalid', 'add', 'README.md'], { cwd: project });
  execFileSync('git', ['-c', 'user.name=ClaudeVille Smoke', '-c', 'user.email=smoke@example.invalid', 'commit', '-q', '-m', 'fixture'], { cwd: project });
  writeJsonLine(path.join(tmpHome, '.claude', 'history.jsonl'), {
    sessionId,
    project,
    timestamp: Date.now(),
    display: 'runtime watcher fixture',
  });
  writeJsonLine(transcript, {
    type: 'assistant',
    timestamp: new Date().toISOString(),
    message: { model: 'fixture', content: [] },
  });
  fs.mkdirSync(path.join(tmpHome, '.claude', 'sessions'), { recursive: true });
  fs.mkdirSync(path.join(tmpHome, '.claude', 'teams'), { recursive: true });

  server = await startIsolatedServer({
    home: tmpHome,
    env: {
      PATH: process.env.PATH,
      CLAUDEVILLE_DISABLE_GIT_ENRICHMENT: '0',
      CLAUDEVILLE_REPOSITORY_SCAN_ROOT: path.join(tmpHome, 'missing-repository-scan-root'),
      CLAUDEVILLE_WATCH_ZERO_CLIENT_GRACE_MS: '250',
      CLAUDEVILLE_TRANSCRIPT_ASYNC_THRESHOLD_BYTES: String(64 * 1024),
    },
  });
  const runtimePort = server.port;

  let installedAt = null;
  const initial = await poll(async () => {
    const perf = await requestJson(runtimePort, '/api/perf');
    const ready = perf.watchers?.configured > 0
      && (perf.watchers.stableInstalled > 0 || hasWatchResourceExhaustion(perf));
    if (!ready) return null;
    if (installedAt === null) installedAt = Date.now();
    // On Linux, /api/perf caches /proc inotify counts for 15s; if a readiness
    // poll raced ahead of watcher install and cached watchEntries: 0, wait for
    // a fresh post-install linux.sampledAt sample.
    if (process.platform === 'linux' && perf.watchers.stableInstalled > 0) {
      const linux = perf.watchers.linux;
      if (!linux || (linux.watchEntries === 0 && !(linux.sampledAt >= installedAt))) {
        return null;
      }
    }
    return perf;
  }, { timeoutMs: 20_000, intervalMs: 150 });
  const degradedWatchers = initial.watchers.stableInstalled === 0;
  if (degradedWatchers) {
    assert.ok(hasWatchResourceExhaustion(initial), 'watcher installation failed without a resource-exhaustion diagnostic');
    assert.ok(initial.recursiveWatchFallbacks > 0, 'watcher resource exhaustion did not install stat fallbacks');
    assert.ok(initial.watchers.probePaths > 0, 'watcher resource exhaustion did not retain active probes');
  }
  assert.equal(initial.watchers.dynamicEnabled, false);
  assert.equal(initial.watchers.dynamicInstalled, 0);
  const footprintScript = path.join(repoRoot, 'scripts', 'smoke', 'watcher-footprint.mjs');
  const footprintUrl = `${server.baseUrl}/api/perf`;
  execFileSync(process.execPath, [footprintScript, '--url', footprintUrl, '--max', '1000'], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (initial.watchers.linux?.watchEntries > 0) {
    assert.throws(
      () => execFileSync(process.execPath, [footprintScript, '--url', footprintUrl, '--max', '0'], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      }),
      'a deliberately low watcher bound must fail against the fresh server process',
    );
  }

  wsClient = new WsTestClient(runtimePort, 5_000);
  await wsClient.connect();
  const connected = await poll(async () => {
    const perf = await requestJson(runtimePort, '/api/perf');
    return perf.watchers?.dynamicEnabled && perf.watchers.dynamicRequested > 0 ? perf : null;
  });
  assert.equal(connected.watchers.dynamicEnabled, true);
  assert.ok(connected.watchers.canonical <= connected.watchers.configured);
  if (degradedWatchers) {
    assert.ok(
      connected.watchers.dynamicInstalled > 0 || hasWatchResourceExhaustion(connected),
      'dynamic watchers were unavailable without a resource-exhaustion diagnostic',
    );
    assert.ok(connected.watchers.probePaths > 0, 'degraded dynamic watchers did not retain probes');
  } else {
    assert.ok(connected.watchers.dynamicInstalled > 0);
  }

  writeJsonLine(largeTranscript, {
    type: 'assistant',
    message: { role: 'assistant', usage: { input_tokens: 13, output_tokens: 17 }, content: [] },
  });
  const sparseOffset = 256 * 1024 * 1024;
  fs.truncateSync(largeTranscript, sparseOffset);
  const largeFd = fs.openSync(largeTranscript, 'r+');
  const largeTail = Buffer.from(`\n${JSON.stringify({
    type: 'assistant',
    message: { role: 'assistant', usage: { input_tokens: 19, output_tokens: 23 }, content: [] },
  })}\n`);
  fs.writeSync(largeFd, largeTail, 0, largeTail.length, sparseOffset);
  fs.closeSync(largeFd);

  const beforeLargeScan = await requestJson(runtimePort, '/api/perf');
  const detailPath = `/api/session-detail?provider=claude&sessionId=${encodeURIComponent(largeSessionId)}&project=${encodeURIComponent(project)}`;
  const detailStartedAt = performance.now();
  const pendingDetail = await requestJson(runtimePort, detailPath);
  const detailDurationMs = performance.now() - detailStartedAt;
  assert.ok(detailDurationMs < 2000, `oversized detail blocked for ${detailDurationMs.toFixed(1)}ms`);
  assert.deepEqual(pendingDetail.tokenUsage, {
    availability: 'unavailable',
    input: 0,
    output: 0,
    totalInput: 0,
    totalOutput: 0,
    cacheRead: 0,
    cacheCreate: 0,
    contextWindow: 0,
    contextWindowMax: 0,
    turnCount: 0,
  });
  const pendingPerf = await requestJson(runtimePort, '/api/perf');
  assert.ok(pendingPerf.providers.claude.transcriptAggregate.pending > 0);
  const healthStartedAt = performance.now();
  await requestJson(runtimePort, '/api/providers');
  const healthDurationMs = performance.now() - healthStartedAt;
  assert.ok(healthDurationMs < 1000, `provider health request took ${healthDurationMs.toFixed(1)}ms`);
  const completedPerf = await poll(async () => {
    const perf = await requestJson(runtimePort, '/api/perf');
    const aggregate = perf.providers.claude.transcriptAggregate;
    return aggregate.pending === 0 && perf.dirty.marks > beforeLargeScan.dirty.marks
      ? perf
      : null;
  }, { timeoutMs: 10_000, intervalMs: 50 });
  assert.ok(completedPerf.providers.claude.transcriptAggregate.oversizedLines >= 1);
  const completedDetail = await poll(async () => {
    const detail = await requestJson(runtimePort, detailPath);
    return detail.tokenUsage?.turnCount === 2 ? detail : null;
  }, { timeoutMs: 5000, intervalMs: 50 });
  assert.equal(completedDetail.tokenUsage.totalInput, 32);
  assert.equal(completedDetail.tokenUsage.totalOutput, 40);

  const idleBaseline = await poll(async () => {
    const perf = await requestJson(runtimePort, '/api/perf');
    return perf.dirty.providerDataDirty === false
      && perf.gitEnrichment.workerActiveJobs === 0
      && perf.gitEnrichment.workerQueueDepth === 0
      ? perf
      : null;
  }, { timeoutMs: 5000, intervalMs: 50 });
  await new Promise((resolve) => setTimeout(resolve, 2200));
  const beforeAppend = await requestJson(runtimePort, '/api/perf');
  assert.equal(
    beforeAppend.gitEnrichment.gitCommandCount,
    idleBaseline.gitEnrichment.gitCommandCount,
    'warm no-change interval must not execute Git commands',
  );
  writeJsonLine(transcript, {
    type: 'assistant',
    timestamp: new Date().toISOString(),
    message: { model: 'fixture', content: [{ type: 'text', text: 'append' }] },
  });
  const afterAppend = await poll(async () => {
    const perf = await requestJson(runtimePort, '/api/perf');
    return perf.watchers.probeChanges > beforeAppend.watchers.probeChanges ? perf : null;
  }, { timeoutMs: 5000, intervalMs: 200 });
  assert.ok(afterAppend.runtime.memory.rss > 0);
  assert.ok(afterAppend.runtime.eventLoop.delayMs.p95 !== undefined);
  assert.ok(afterAppend.tailCache.entries >= 0);
  const appendGitCommands = afterAppend.gitEnrichment.gitCommandCount - beforeAppend.gitEnrichment.gitCommandCount;
  assert.ok(appendGitCommands <= 15, `single append executed ${appendGitCommands} Git commands`);
  const sessionStageMaxMs = Math.max(
    0,
    ...afterAppend.recentBroadcasts.map((broadcast) => Number(broadcast.stages?.sessions) || 0),
  );
  assert.ok(sessionStageMaxMs < 1000, `session-stage max was ${sessionStageMaxMs}ms`);

  wsClient.close();
  wsClient = null;
  const retired = await poll(async () => {
    const perf = await requestJson(runtimePort, '/api/perf');
    return perf.watchers.dynamicEnabled === false ? perf : null;
  }, { timeoutMs: 5000, intervalMs: 100 });
  assert.equal(retired.watchers.dynamicInstalled, 0);
  if (degradedWatchers) {
    assert.ok(hasWatchResourceExhaustion(retired));
    assert.ok(retired.recursiveWatchFallbacks > 0);
  } else {
    assert.ok(retired.watchers.stableInstalled > 0);
  }
  if (retired.watchers.linux?.watchEntries != null) {
    assert.ok(retired.watchers.linux.watchEntries < 1000);
  }

  await server.stop();
  server = null;
  console.log(
    `watcher runtime smoke passed${degradedWatchers ? ' (degraded: inotify resources exhausted)' : ''} `
    + `(detail ${detailDurationMs.toFixed(1)}ms, health ${healthDurationMs.toFixed(1)}ms, `
    + `append git commands ${appendGitCommands}, session-stage max ${sessionStageMaxMs}ms)`,
  );
} finally {
  wsClient?.close();
  if (server) {
    try { await server.stop(); } catch { /* best effort */ }
  }
  fs.rmSync(tmpHome, { recursive: true, force: true });
}
