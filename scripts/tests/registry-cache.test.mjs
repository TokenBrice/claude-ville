import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';

const require = createRequire(import.meta.url);
const threshold = 120_000;

test('scoped refreshes cannot postpone reconciliation or revive a globally invalidated overlay base', t => {
  const oldGit = process.env.CLAUDEVILLE_DISABLE_GIT_ENRICHMENT;
  process.env.CLAUDEVILLE_DISABLE_GIT_ENRICHMENT = '1';
  t.after(() => {
    if (oldGit === undefined) delete process.env.CLAUDEVILLE_DISABLE_GIT_ENRICHMENT;
    else process.env.CLAUDEVILLE_DISABLE_GIT_ENRICHMENT = oldGit;
  });
  const registry = require('../../claudeville/adapters/index.js');
  let now = 1_800_000_000_000;
  t.mock.method(Date, 'now', () => now);
  const scans = { claude: 0, codex: 0 };
  for (const adapter of registry.adapters) {
    const { provider } = adapter;
    t.mock.method(adapter, 'isAvailable', () => Object.hasOwn(scans, provider));
    t.mock.method(adapter, 'getActiveSessions', () => [{
      sessionId: provider, lastActivity: now, lastMessage: String(++scans[provider]), optional: undefined,
    }]);
    if (adapter.invalidateCachesForDirty) t.mock.method(adapter, 'invalidateCachesForDirty', () => {});
    if (adapter.invalidateCaches) t.mock.method(adapter, 'invalidateCaches', () => {});
  }

  registry.getActiveProviders();
  const early = registry.getProviderHealth().find(row => row.id === 'codex');
  assert.equal(early.health, 'empty');
  assert.equal(early.lastScanStartedAt, null);
  const [row] = registry.getAllSessions(threshold);
  assert.equal(Object.hasOwn(row, 'optional'), false);
  assert.equal(Object.hasOwn(row, 'promptDetail'), false);
  assert.equal(registry.getProviderHealth().find(item => item.id === 'codex').health, 'healthy');
  for (let tick = 1; tick <= 4; tick++) {
    now += 500;
    registry.invalidateSessionCaches({ provider: 'claude', dirty: { kind: 'transcript' } });
    registry.getAllSessions(threshold);
    assert.equal(scans.codex, tick === 4 ? 2 : 1);
  }
  assert.equal(scans.claude, 5);
  registry.invalidateSessionCaches({ dirty: { kind: 'reconcile', reason: 'first-websocket-client' } });
  const stale = registry.getCachedSessionsWithOverlays(threshold);
  assert.equal(stale.find(session => session.provider === 'codex').lastMessage, '2');
  assert.deepEqual(scans, { claude: 5, codex: 2 });
  registry.invalidateSessionCaches();
  assert.equal(registry.getCachedSessionsWithOverlays(threshold), null);
  registry.getAllSessions(threshold, { overlayOnly: true });
  assert.deepEqual(scans, { claude: 6, codex: 3 });
});
