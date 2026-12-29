import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { readdirSync, realpathSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { inspect } from 'node:util';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// These suites assert real timing budgets or depend on tight timer windows.
const SERIAL_TESTS = new Set([
  'agent-hooks.test.mjs',
  'building-panel-model.test.mjs',
  'chronicle-loom.test.mjs',
  'claude-scan-budget.test.mjs',
  'coast-bake-slicing-perf.test.mjs',
  'four-seasons-timing.test.mjs',
  'ground-bake-timing.test.mjs',
  'hobotnica-push.test.mjs',
  'opencode-adapter.test.mjs',
  'r2-12.git-worker.test.mjs',
  'room-shadow-classes.test.mjs',
  'shader-recolor-parity-timing.test.mjs',
  't3code-discovery-timing.test.mjs',
  'w0-b.flow-fields.test.mjs',
  'w5-c.orca-auction.test.mjs',
  'w6-b-wire.chronicle-loom-live.test.mjs',
]);

const signalExitCodes = { SIGINT: 130, SIGTERM: 143 };
const preload = `--require=${fileURLToPath(import.meta.url)}`;

// Node loads this same module as a reporter in the preloaded test runner.
// Render errors ourselves so TAP/spec defaults and summary events can vary by Node.
export default async function* compactReporter(events) {
  let passed = 0, failed = 0, skipped = 0;
  const stderr = new Map();
  for await (const { type, data } of events) {
    if (type === 'test:stderr') stderr.set(data.file, (stderr.get(data.file) ?? '') + data.message);
    if (type !== 'test:pass' && type !== 'test:fail') continue;
    if (data.skip || data.todo) { skipped++; continue; }
    if (type === 'test:pass') { passed++; continue; }
    failed++;
    const { error } = data.details;
    const location = [data.file, data.line, data.column].filter(Boolean).join(':');
    yield `\nFAIL ${location} ${data.name}\n`;
    if (stderr.has(data.file)) {
      yield stderr.get(data.file);
      stderr.delete(data.file);
    }
    yield inspect(error?.cause ?? error, { depth: null, maxArrayLength: null, maxStringLength: null }) + '\n';
  }
  yield `Unit tests (${process.env.CLAUDEVILLE_TEST_LANE}) ${passed} passed, ${failed} failed, ${skipped} skipped\n`;
}

async function runUnit() {
  const directory = fileURLToPath(new URL('.', import.meta.url));
  const files = readdirSync(directory, { withFileTypes: true })
    .filter(entry => entry.isFile() && entry.name.endsWith('.test.mjs'))
    .map(entry => entry.name)
    .sort();
  for (const file of SERIAL_TESTS) {
    assert.ok(files.includes(file), `Serial unit test is missing: ${file}`);
  }

  let concurrency = Math.min(8, Math.max(4, availableParallelism() - 1));
  let reporter = import.meta.url;
  const selected = new Set();
  const args = process.argv.slice(2);
  const options = {};
  let focused = false;
  let dryRun = false;
  for (const arg of args) {
    if (arg === '--changed') {
      focused = true;
    } else if (arg === '--for') {
      options.paths = [];
      focused = true;
    } else if (arg.startsWith('--since=')) {
      options.since = arg.slice('--since='.length);
      assert.ok(options.since, 'Expected --since=<ref>');
      focused = true;
    } else if (arg === '--deep') {
      options.deep = true;
    } else if (arg.startsWith('--hub-cap=')) {
      options.hubCap = Number(arg.slice('--hub-cap='.length));
    } else if (arg === '--list' || arg === '--route') {
      dryRun = true;
    } else if (arg === '--verbose') {
      reporter = 'spec';
    } else if (arg === '--strict-timing') {
      process.env.CLAUDEVILLE_STRICT_TIMING = '1';
    } else if (arg.startsWith('--test-concurrency=')) {
      concurrency = Number(arg.slice('--test-concurrency='.length));
      assert.ok(Number.isSafeInteger(concurrency) && concurrency > 0, 'Expected --test-concurrency=<positive integer>');
    } else if (options.paths && !arg.startsWith('--')) {
      options.paths.push(arg);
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

  if (focused) {
    assert.equal(selected.size, 0, 'Use --for before paths in focused mode');
    const { changedPaths, selectTests } = await import('./support/select-tests.mjs');
    const root = resolve(directory, '../..');
    const plan = selectTests(root, changedPaths(root, options), options);
    for (const warning of plan.warnings) console.warn(warning);
    for (const name of [...plan.reasons.keys()].sort()) {
      assert.ok(files.includes(name), `Focused suite is missing: ${name}`);
      selected.add(name);
      if (dryRun) console.log(`${name} — ${[...plan.reasons.get(name)].join(', ')}`);
    }
    for (const command of plan.advice) console.log(`Recommended: ${command}`);
    const run = (command, args) => {
      if (dryRun) console.log(`Would run: ${[command, ...args].join(' ')}`);
      else execFileSync(command, args, { cwd: root, stdio: 'inherit' });
    };
    const runNpm = (npmArgs) => {
      if (dryRun) {
        console.log(`Would run: npm ${npmArgs.join(' ')}`);
      } else if (process.env.npm_execpath) {
        execFileSync(process.execPath, [process.env.npm_execpath, ...npmArgs], { cwd: root, stdio: 'inherit' });
      } else {
        execFileSync(process.platform === 'win32' ? 'npm.cmd' : 'npm', npmArgs, {
          cwd: root,
          stdio: 'inherit',
          shell: process.platform === 'win32',
        });
      }
    };
    if (plan.syntax.length) run(process.execPath, ['scripts/check-syntax.cjs', ...plan.syntax]);
    for (const script of plan.guards) runNpm(['run', script]);
    if (dryRun) return;
  }
  const lanes = { parallel: [], serial: [] };
  for (const file of files) {
    if (selected.size > 0 && !selected.has(file)) continue;
    lanes[SERIAL_TESTS.has(file) ? 'serial' : 'parallel'].push(resolve(directory, file));
  }

  if (dryRun) {
    for (const [lane, tests] of Object.entries(lanes)) for (const file of tests) console.log(`${lane} ${file}`);
    return;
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
    if (reporter === 'spec') console.log(`Unit tests (${lane}): ${paths.length} files, concurrency ${workers}`);
    activeChild = spawn(process.execPath, [preload, '--test', `--test-reporter=${reporter}`, `--test-concurrency=${workers}`, ...paths], {
      env: { ...process.env, CLAUDEVILLE_TEST_LANE: lane },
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
