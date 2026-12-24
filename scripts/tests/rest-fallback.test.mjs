import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';

const require = createRequire(import.meta.url);

test('REST-only readers reconcile on demand without renewing provider age on hooks or retries', (t) => {
  const adapters = require('../../claudeville/adapters');
  let now = 1_800_000_000_000;
  let scans = 0;
  let live = [];
  let onScan;
  t.mock.method(Date, 'now', () => now);
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });
  t.mock.method(adapters, 'getAllWatchPaths', () => []);
  t.mock.method(adapters, 'getCachedSessionsWithOverlays', () => live);
  t.mock.method(adapters, 'getAllSessions', (_, { overlayOnly }) => {
    if (!overlayOnly) live = [{ sessionId: 'probe', lastMessage: String(++scans) }];
    onScan?.();
    return live;
  });
  const invalidate = t.mock.method(adapters, 'invalidateSessionCaches', () => {});
  const { createWatchManager } = require('../../claudeville/server/watchManager');
  const watch = createWatchManager({
    getClientCount: () => 0,
    isShuttingDown: () => false,
    claudeAdapter: { registryProcessChanged: () => false },
    serverPerf: { dirtyMarks: 0, reconciliations: 0 },
    sampleLinuxWatcherCount() {},
  });
  t.after(() => watch.stopWatchTimers());
  const read = () => watch.collectSessionsForClients({ allowStale: true, reason: 'api' }).sessions[0].lastMessage;
  watch.startFileWatcher([]);
  assert.equal(read(), '1');
  now += 29_999;
  watch.markProviderDataDirty({ kind: 'overlay', reason: 'hook' });
  assert.equal(read(), '1');
  now++;
  assert.equal(read(), '2');
  assert.equal(read(), '2');
  assert.equal(invalidate.mock.callCount(), 1);

  now += 3_600_000;
  t.mock.timers.tick(3_600_000);
  assert.equal(scans, 3, 'the idle scheduler scans once per reconciliation');
  assert.equal(read(), '3');
  assert.equal(read(), '3');
  assert.equal(invalidate.mock.callCount(), 2);

  watch.markProviderDataDirty({ provider: 'gemini', kind: 'transcript' });
  const pending = watch.getWatchPerf().dirty;
  assert.ok(pending.nextScanAt > now);
  assert.equal(read(), '3');
  assert.equal(read(), '3');
  assert.deepEqual(watch.getSessionScanStatus(), { scanning: true, staleAt: now });
  assert.deepEqual(watch.getWatchPerf().dirty, pending);
  now = pending.nextScanAt;
  assert.equal(read(), '4');
  assert.equal(read(), '4');
  assert.deepEqual(watch.getSessionScanStatus(), { scanning: false, staleAt: null });

  now += 30_000;
  onScan = () => watch.markProviderDataDirty({ provider: 'gemini', kind: 'transcript' });
  assert.equal(read(), '5');
  onScan = null;
  assert.equal(watch.getSessionScanStatus().scanning, true);
  assert.equal(watch.getWatchPerf().dirty.scanScheduled, false);
  assert.equal(read(), '5');
  now = watch.getWatchPerf().dirty.nextScanAt;
  assert.equal(read(), '6');
  assert.equal(watch.getSessionScanStatus().scanning, false);
});
