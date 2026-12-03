import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import test from 'node:test';
import { waitForExit } from '../smoke/support/isolated-server.mjs';

test('waitForExit recognizes a child that already exited from a signal', async () => {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)']);
  const exit = once(child, 'exit');
  assert.equal(child.kill('SIGTERM'), true);
  await exit;
  assert.equal(child.exitCode, null);
  assert.equal(child.signalCode, 'SIGTERM');
  assert.equal(await waitForExit(child, 0), true);
});
