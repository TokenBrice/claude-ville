import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { runReplay } from '../../smoke/r1-18.e2e-replay.mjs';
import { startIsolatedServer } from '../../smoke/support/isolated-server.mjs';
import { makeTempDir } from '../support/tmp.mjs';

const GLM_ID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const USAGE_PERCENT = 73;

function seedOuterProviderDirs(t) {
  const root = makeTempDir('claudeville-outer-provider-dirs-');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const glmDir = join(root, 'glm');
  const t3Dir = join(root, 't3');
  const cacheDir = join(t3Dir, 'caches');
  mkdirSync(glmDir);
  mkdirSync(cacheDir, { recursive: true });
  const now = new Date().toISOString();
  writeFileSync(join(glmDir, `${GLM_ID}.json`), JSON.stringify({
    sessionId: GLM_ID, model: 'glm-5.4', cwd: root, updatedAt: now,
    messages: [{ role: 'user', content: 'Outer GLM sentinel', timestamp: now }],
  }));
  writeFileSync(join(cacheDir, 'antigravity.json'), JSON.stringify({
    usageLimits: {
      checkedAt: now,
      windows: [{ id: 'gemini-weekly', usedPercent: USAGE_PERCENT }],
    },
  }));
  const env = { CLAUDEVILLE_GLM_ACP_SESSION_DIR: glmDir, CLAUDEVILLE_T3_DIR: t3Dir };
  for (const [key, value] of Object.entries(env)) {
    const before = process.env[key];
    t.after(() => {
      if (before === undefined) delete process.env[key];
      else process.env[key] = before;
    });
    process.env[key] = value;
  }
  return env;
}

async function readServer(baseUrl, path, headers) {
  const response = await fetch(baseUrl + path, { headers, signal: AbortSignal.timeout(5_000) });
  assert.equal(response.status, 200, path);
  return response.json();
}

test('isolated server ignores discoverable GLM sessions and T3 quota inherited from outside HOME', async (t) => {
  const env = seedOuterProviderDirs(t);
  const explicit = await startIsolatedServer({ env });
  try {
    const { sessions } = await readServer(explicit.baseUrl, '/api/sessions?force=1', { 'X-ClaudeVille-Request': '1' });
    assert.ok(sessions.some((session) => session.sessionId === `zai-${GLM_ID}`), 'control: GLM sentinel is discoverable');
    const { antigravity } = await readServer(explicit.baseUrl, '/api/usage');
    assert.equal(antigravity.geminiWeekly.usedPercent, USAGE_PERCENT, 'control: T3 quota sentinel is discoverable');
  } finally {
    await explicit.stop();
  }

  const isolated = await startIsolatedServer();
  try {
    const { sessions } = await readServer(isolated.baseUrl, '/api/sessions?force=1', { 'X-ClaudeVille-Request': '1' });
    assert.ok(!sessions.some((session) => session.sessionId === `zai-${GLM_ID}`));
    const { antigravity } = await readServer(isolated.baseUrl, '/api/usage');
    assert.equal(antigravity, null);
  } finally {
    await isolated.stop();
  }
});

test('real multi-provider pipeline isolates outer provider dirs and replays WebSocket deltas and snapshots', async (t) => {
  seedOuterProviderDirs(t);
  const summary = await runReplay();

  assert.deepEqual(summary.providers, ['claude', 'codex', 'gemini', 'opencode']);
  assert.equal(summary.deltaSeq, summary.initialSeq + 1);
  assert.ok(summary.deltaOps > 0);
  assert.ok(summary.floorSeq > summary.deltaSeq);
  assert.ok(summary.floorDelayMs >= 20_000);
});
