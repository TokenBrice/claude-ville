import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { makeOwnedTempDir } from './support/tmp.mjs';

const require = createRequire(import.meta.url);
const { createWatchTopology, WATCH_FALLBACK_MAX_ENTRIES } = require('../../claudeville/server/watchTopology');

function fixture(t) {
  const root = fs.realpathSync(makeOwnedTempDir(t, 'watch-topology-'));
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_800_000_000_000 });
  const dirty = [];
  const serverPerf = {
    watchFailures: 0, watchFailureDetails: [], stableWatchPaths: 0, dynamicWatchPaths: 0,
    fallbackScans: 0, fallbackEntriesScanned: 0, fallbackChanges: 0, probeScans: 0, probeChanges: 0,
  };
  const topology = createWatchTopology({
    getClientCount: () => 1,
    isShuttingDown: () => false,
    serverPerf,
    recordWatchFailureDetail: detail => serverPerf.watchFailureDetails.push(detail),
    sampleLinuxWatcherCount() {},
    markProviderDataDirty: descriptor => dirty.push(descriptor),
    debouncedBroadcast() {},
    debouncedWatchRefresh() {},
  });
  t.after(() => {
    topology.cancelDynamicWatchRetirement();
    topology.clearWatchers();
  });
  return { root, topology, dirty };
}

test('canonical targets retain stable coverage and merged provider metadata across refreshes', t => {
  const { root, topology } = fixture(t);
  const directory = path.join(root, 'sessions');
  const alias = path.join(root, 'alias');
  fs.mkdirSync(directory);
  fs.symlinkSync(directory, alias, 'junction');
  const targets = topology.canonicalizeWatchDescriptors([
    { type: 'directory', path: alias, provider: 'codex', scope: 'active', filter: '.jsonl', probe: true },
    { type: 'directory', path: directory, provider: 'claude', scope: 'discovery', filter: '.json' },
  ]);
  assert.equal(targets.length, 1);
  const [target] = targets;
  assert.equal(target.path, directory);
  assert.deepEqual(target.providers, ['claude', 'codex']);
  assert.deepEqual(target.filters, ['.json', '.jsonl']);
  assert.deepEqual(target.scopes, ['active', 'discovery']);
  assert.equal(target.dynamic, false);
  assert.equal(target.probe, true);
  assert.deepEqual(topology.canonicalizeWatchDescriptors(targets), targets);
});

test('a fallback left out by a full directory scan goes first on the next tick', t => {
  const { root, topology, dirty } = fixture(t);
  const file = path.join(root, 'later.jsonl');
  fs.writeFileSync(file, '');
  t.mock.method(fs, 'watch', () => { throw new Error('ENOSPC'); });
  const entries = Array.from({ length: WATCH_FALLBACK_MAX_ENTRIES }, (_, i) => ({
    name: String(i), isDirectory: () => true,
  }));
  const readdir = fs.readdirSync;
  t.mock.method(fs, 'readdirSync', (dir, options) => dir === root ? entries.slice() : readdir(dir, options));
  const stat = fs.statSync;
  t.mock.method(fs, 'statSync', (name, ...args) =>
    name !== file && path.dirname(name) === root ? { mtimeMs: 1 } : stat(name, ...args));
  topology.applyWatchPaths([{ type: 'directory', path: root }, { type: 'file', path: file }]);
  fs.appendFileSync(file, 'changed');
  topology.runRecursiveWatchFallbackChecks();
  const scans = () => topology.getWatchPerf().recursiveWatchFallbackDetails.map(row => row.lastScanAt);
  const first = Date.now();
  assert.deepEqual(scans(), [first, null]);
  assert.deepEqual(dirty, []);
  t.mock.timers.tick(2_000);
  topology.runRecursiveWatchFallbackChecks();
  assert.deepEqual(scans(), [first, Date.now()]);
  assert.deepEqual(dirty.map(row => row.path), [file]);
});

test('removing a failed target cancels its retry while another recovers from fallback', t => {
  const { root, topology } = fixture(t);
  const paths = ['keep', 'drop'].map(name => {
    const file = path.join(root, name);
    fs.writeFileSync(file, '');
    return { type: 'file', path: file };
  });
  const attempts = [];
  let available = false;
  t.mock.method(fs, 'watch', file => {
    attempts.push(file);
    if (!available) throw new Error('ENOSPC');
    return { close() {} };
  });
  topology.applyWatchPaths(paths);
  const retries = () => topology.getWatchPerf().cacheSizes.watchRetries.entries;
  assert.equal(retries(), 2);
  topology.applyWatchPaths([paths[0]]);
  assert.equal(retries(), 1);
  assert.equal(topology.watcherTopologySnapshot().fallbacks, 1);
  available = true;
  t.mock.timers.tick(200);
  assert.deepEqual(attempts, [paths[0].path, paths[1].path, paths[0].path]);
  assert.equal(retries(), 0);
  assert.equal(topology.watcherTopologySnapshot().installed, 1);
  assert.equal(topology.watcherTopologySnapshot().fallbacks, 0);
});

test('shutdown closes each watcher once and discards probes, retries and late events', t => {
  const { root, topology, dirty } = fixture(t);
  const handles = [];
  t.mock.method(fs, 'watch', (_file, listener) => {
    const handle = Object.assign(new EventEmitter(), { close: t.mock.fn(), listener });
    handles.push(handle);
    return handle;
  });
  const file = path.join(root, 'active.jsonl');
  fs.writeFileSync(file, '');
  topology.enableDynamicWatchers();
  topology.applyWatchPaths([
    { type: 'directory', path: root },
    { type: 'file', path: file, scope: 'active', probe: true },
  ]);
  topology.runActiveWatchProbes();
  assert.equal(topology.getWatchPerf().cacheSizes.watchProbeSignatures.entries, 1);
  handles[0].emit('error', new Error('ENOSPC'));
  assert.equal(topology.getWatchPerf().cacheSizes.watchRetries.entries, 1);
  topology.clearWatchers();
  assert.equal(topology.getWatchPerf().cacheSizes.watchRetries.entries, 0);
  topology.clearWatchers();
  handles[1].listener('rename');
  handles[1].emit('error', new Error('late error'));
  t.mock.timers.tick(10_000);
  assert.deepEqual(handles.map(handle => handle.close.mock.callCount()), [1, 1]);
  assert.deepEqual(dirty, []);
  assert.equal(topology.watcherTopologySnapshot().installed, 0);
  for (const cache of Object.values(topology.getWatchPerf().cacheSizes)) assert.equal(cache.entries, 0);
});
