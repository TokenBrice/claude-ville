import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readdirSync, realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// These suites assert real timing budgets or depend on tight timer windows.
const serialFiles = new Set([
  'agent-hooks.test.mjs',
  'agent-manager-digest.test.mjs',
  'bridge-traffic-controller.test.mjs',
  'building-panel-model.test.mjs',
  'chronicle-loom.test.mjs',
  'claude-scan-budget.test.mjs',
  'coast-bake-slicing-perf.test.mjs',
  'hobotnica-push.test.mjs',
  'moment-staging.test.mjs',
  'p3-server-codex-backscan.test.mjs',
  'r2-12.git-worker.test.mjs',
  'room-shadow-classes.test.mjs',
  'shader-recolor-parity.test.mjs',
  'v069-hall-of-lives.test.mjs',
  'v069-t3code-adapters.test.mjs',
  'w0-b.flow-fields.test.mjs',
  'w1-a.ground-1x1.test.mjs',
  'w2-c.four-seasons.test.mjs',
  'w3-f.audio-priority.test.mjs',
  'w5-c.orca-auction.test.mjs',
  'w6-b-wire.chronicle-loom-live.test.mjs',
]);

const signalExitCodes = { SIGINT: 130, SIGTERM: 143 };
const preload = `--require=${fileURLToPath(import.meta.url)}`;

async function runUnit() {
  const directory = fileURLToPath(new URL('.', import.meta.url));
  const files = readdirSync(directory, { withFileTypes: true })
    .filter(entry => entry.isFile() && entry.name.endsWith('.test.mjs'))
    .map(entry => entry.name)
    .sort();
  for (const file of serialFiles) {
    assert.ok(files.includes(file), `Serial unit test is missing: ${file}`);
  }

  let concurrency = 4;
  const selected = new Set();
  for (const arg of process.argv.slice(2)) {
    if (arg.startsWith('--test-concurrency=')) {
      concurrency = Number(arg.slice('--test-concurrency='.length));
      assert.ok(Number.isSafeInteger(concurrency) && concurrency > 0, 'Expected --test-concurrency=<positive integer>');
    } else {
      const path = resolve(arg);
      let file = files.find(name => name === arg || resolve(directory, name) === path);
      if (!file) {
        try {
          const realPath = realpathSync(path);
          file = files.find(name => resolve(directory, name) === realPath);
        } catch { /* Report unmatched paths below. */ }
      }
      assert.ok(file, `Expected a top-level unit test file: ${arg}`);
      selected.add(file);
    }
  }

  const lanes = { parallel: [], serial: [] };
  for (const file of files) {
    if (selected.size > 0 && !selected.has(file)) continue;
    lanes[serialFiles.has(file) ? 'serial' : 'parallel'].push(resolve(directory, file));
  }

  let activeChild;
  let cancelled = false;
  function cancel(signal) {
    cancelled = true;
    process.exitCode = signalExitCodes[signal];
    activeChild?.kill(signal);
  }
  process.on('SIGTERM', cancel);
  process.on('SIGINT', cancel);

  for (const [lane, paths] of Object.entries(lanes)) {
    if (cancelled) break;
    if (paths.length === 0) continue;
    const workers = lane === 'serial' ? 1 : concurrency;
    console.log(`Unit tests (${lane}): ${paths.length} files, concurrency ${workers}`);
    activeChild = spawn(process.execPath, [preload, '--test', `--test-concurrency=${workers}`, ...paths], {
      stdio: 'inherit',
    });
    const [status, signal] = await once(activeChild, 'exit');
    activeChild = undefined;
    if (status !== 0) process.exitCode ||= status ?? 1;
    const terminationSignal = signal ?? Object.keys(signalExitCodes).find(name => signalExitCodes[name] === status);
    if (terminationSignal) {
      console.error(`Unit tests (${lane}) terminated by ${terminationSignal}`);
      break;
    }
  }
}

if (process.execArgv.includes(preload)) {
  // Let Node tear down the tests, but distinguish a signal from an ordinary test failure.
  if (!process.env.NODE_TEST_CONTEXT) {
    for (const [signal, code] of Object.entries(signalExitCodes)) {
      process.once(signal, () => {
        if (process.listenerCount(signal) === 0) process.kill(process.pid, signal);
        else process.once('exit', () => { process.exitCode = code; });
      });
    }
  }
} else {
  runUnit().catch(error => {
    console.error(error);
    process.exitCode ||= 1;
  });
}
