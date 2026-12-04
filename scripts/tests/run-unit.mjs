import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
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
    const file = files.find(name => name === arg || resolve(directory, name) === path);
    assert.ok(file, `Expected a top-level unit test file: ${arg}`);
    selected.add(file);
  }
}

const lanes = { parallel: [], serial: [] };
for (const file of files) {
  if (selected.size > 0 && !selected.has(file)) continue;
  lanes[serialFiles.has(file) ? 'serial' : 'parallel'].push(resolve(directory, file));
}

for (const [lane, paths] of Object.entries(lanes)) {
  if (paths.length === 0) continue;
  const workers = lane === 'serial' ? 1 : concurrency;
  console.log(`Unit tests (${lane}): ${paths.length} files, concurrency ${workers}`);
  const result = spawnSync(process.execPath, ['--test', `--test-concurrency=${workers}`, ...paths], {
    stdio: 'inherit',
  });
  if (result.error) throw result.error;
  if (result.signal) console.error(`Unit tests (${lane}) terminated by ${result.signal}`);
  if (result.status !== 0) process.exitCode ||= result.status ?? 1;
}
