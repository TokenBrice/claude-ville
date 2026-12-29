import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import test from 'node:test';
import { makeTempDir } from './support/tmp.mjs';
import { gitEventWireFrom, rehydrateGitEvents } from '../../claudeville/src/application/GitWireCodec.js';
import { eventBus } from '../../claudeville/src/domain/events/DomainEvent.js';
import { WebSocketClient } from '../../claudeville/src/infrastructure/WebSocketClient.js';

const require = createRequire(import.meta.url);
const {
  createJsonPatch, DELTA_MAX_PATCH_BYTES, DELTA_MAX_PATCH_CEILING_BYTES, DELTA_MAX_PATCH_OPS, keyedBroadcastState, serializeDelta,
} = require('../../claudeville/server/broadcastState.js');
const { WS_BACKPRESSURE_BYTES, WS_DRAIN_STALL_MS, WS_MAX_BUFFERED_BYTES } = require('../../claudeville/server/wsTransport.js');

function applyPatch(document, patch) {
  let result = structuredClone(document);
  for (const operation of patch) {
    const parts = operation.path.slice(1).split('/').map(part => part.replaceAll('~1', '/').replaceAll('~0', '~'));
    if (operation.path === '') {
      assert.notEqual(operation.op, 'remove');
      result = structuredClone(operation.value);
      continue;
    }
    let parent = result;
    for (const part of parts.slice(0, -1)) {
      assert.ok(Object.hasOwn(parent, part), `Missing patch parent ${part}`);
      parent = parent[part];
    }
    const key = parts.at(-1);
    if (Array.isArray(parent)) {
      const index = Number(key);
      assert.ok(Number.isInteger(index) && index >= 0);
      if (operation.op === 'remove') parent.splice(index, 1);
      else if (operation.op === 'add') parent.splice(index, 0, structuredClone(operation.value));
      else parent[index] = structuredClone(operation.value);
    } else if (operation.op === 'remove') {
      delete parent[key];
    } else {
      Object.defineProperty(parent, key, { value: structuredClone(operation.value), configurable: true, enumerable: true, writable: true });
    }
  }
  return result;
}

function coreState(message) {
  const { sessions, gitEventFields, gitEventStringTables, gitEventsById, collisions, teams, usage } = message;
  return { sessions, gitEventFields, gitEventStringTables, gitEventsById, collisions, teams, usage };
}

function reconstruct(keyed) {
  const { sessionsById, sessionOrder, ...shared } = keyed;
  return { sessions: sessionOrder.map(id => {
    assert.ok(Object.hasOwn(sessionsById, id), `Missing keyed session ${id}`);
    return sessionsById[id];
  }), ...shared };
}

class Socket extends EventEmitter {
  constructor() {
    super();
    this.writable = true;
    this.writableLength = 0;
    this.blockWrites = false;
    this.destroyed = false;
    this.messages = [];
  }

  write(frame) {
    if ((frame[0] & 0xf) !== 1) return !this.blockWrites;
    const marker = frame[1] & 0x7f;
    const offset = marker === 127 ? 10 : marker === 126 ? 4 : 2;
    this.messages.push(JSON.parse(frame.subarray(offset).toString('utf8')));
    return !this.blockWrites;
  }

  end() { this.writable = false; }
  destroy() { this.destroyed = true; }
}

test('approval transitions round-trip optional fields and scan-only changes over JSON', t => {
  const previousWindow = globalThis.window;
  globalThis.window = { location: { protocol: 'http:', host: 'fixture.invalid' } };
  const client = new WebSocketClient();
  const updates = [];
  const off = eventBus.on('ws:update', payload => updates.push(payload));
  t.after(() => {
    off();
    client.disconnect();
    if (previousWindow === undefined) delete globalThis.window;
    else globalThis.window = previousWindow;
  });
  const requests = [];
  client.send = message => requests.push(message);
  const base = { sessionId: 'codex-test', lastMessage: 'x'.repeat(1000) };
  const idle = { ...base, promptDetail: undefined, workflowName: undefined, lastResults: [{ exitCode: undefined }] };
  const waiting = { ...base, promptDetail: 'Run tests', workflowName: 'Build', lastResults: [{ exitCode: 0 }] };
  let before = { sessions: [idle] };
  client._handleMessage(JSON.parse(JSON.stringify({ type: 'init', seq: 1, ...before })));
  for (const [session, scanning] of [[waiting, true], [waiting, false], [idle, false]]) {
    const after = { sessions: [session] };
    const patch = createJsonPatch(keyedBroadcastState(before), keyedBroadcastState(after));
    const scan = { scanning, staleAt: scanning ? 123 : null };
    const message = JSON.parse(serializeDelta(patch, JSON.stringify(after), client._seq, 456, scan));
    client._handleMessage(message);
    assert.deepEqual(requests, []);
    assert.deepEqual(updates.at(-1).sessions, JSON.parse(JSON.stringify(after.sessions)));
    assert.equal(updates.at(-1).scanning, scanning);
    assert.equal(updates.at(-1).staleAt, scan.staleAt);
    before = after;
  }
  assert.deepEqual(createJsonPatch({ absent: undefined }, { other: undefined }), []);
  assert.deepEqual(createJsonPatch([1], [undefined, undefined]), [
    { op: 'replace', path: '/0', value: null }, { op: 'add', path: '/1', value: null },
  ]);
});

test('delta size compares UTF-8 bytes against the serialized full state', () => {
  const session = { sessionId: 'session', label: '界'.repeat(35), total: 1, count: 1 };
  const before = { sessions: [session] };
  const after = { sessions: [{ ...session, total: 2, count: 2 }] };
  const patch = createJsonPatch(keyedBroadcastState(before), keyedBroadcastState(after));
  const serializedPatch = JSON.stringify(patch);
  const serializedState = JSON.stringify(after);
  assert.ok(serializedPatch.length > serializedState.length);
  assert.ok(Buffer.byteLength(serializedPatch) < Buffer.byteLength(serializedState));
  assert.deepEqual(JSON.parse(serializeDelta(patch, serializedState, 1, 0)).patch, patch);
});

test('a sparse 100-agent v2 update compacts over 500 field changes into less than 5 KB', (t) => {
  const sessions = Array.from({ length: 100 }, (_, i) => ({
    sessionId: `agent/${i}~`, counts: Array(110).fill(0),
  }));
  const next = { sessions: sessions.map((row, i) => i % 20 ? row : { ...row, counts: row.counts.map(() => 1) }) };
  const before = keyedBroadcastState({ sessions });
  const after = keyedBroadcastState(next);
  const patch = createJsonPatch(before, after);
  const delta = serializeDelta(patch, JSON.stringify(next), 1, 0);
  assert.ok(delta && Buffer.byteLength(delta) < 5_000);
  assert.equal(patch.length, 5);
  assert.deepEqual(applyPatch(before, JSON.parse(delta).patch), structuredClone(after));
  t.diagnostic(`550 changed fields, ${patch.length} operations, ${Buffer.byteLength(delta)} bytes`);
});

test('v2 accepts 600 granular edits and enforces inclusive operation and UTF-8 byte budgets', () => {
  const sessions = Array.from({ length: 100 }, (_, i) => ({
    sessionId: String(i), text: 'x'.repeat(500), values: Array(6).fill(1),
  }));
  const next = { sessions: sessions.map(row => ({ ...row, values: row.values.map(() => 2) })) };
  const patch = createJsonPatch(keyedBroadcastState({ sessions }), keyedBroadcastState(next));
  assert.equal(patch.length, 600);
  assert.ok(serializeDelta(patch, JSON.stringify(next), 1, 0));
  assert.equal(DELTA_MAX_PATCH_OPS, 4000);
  assert.equal(DELTA_MAX_PATCH_BYTES, 65536);
  const op = { op: 'replace', path: '/value', value: '界' };
  op.value += 'x'.repeat(DELTA_MAX_PATCH_BYTES - Buffer.byteLength(JSON.stringify([op])));
  const full = 'x'.repeat(DELTA_MAX_PATCH_BYTES + 100);
  assert.ok(serializeDelta([op], full, 1, 0));
  assert.equal(serializeDelta([op], JSON.stringify([op]), 1, 0), null);
  op.value += 'x';
  assert.equal(serializeDelta([op], full, 1, 0), null);
});

test('the delta byte budget grows to half of a large full state, up to 1 MiB', () => {
  assert.equal(DELTA_MAX_PATCH_CEILING_BYTES, 1024 * 1024);
  const patchOf = (bytes) => {
    const op = { op: 'replace', path: '/value', value: '' };
    op.value = 'x'.repeat(bytes - Buffer.byteLength(JSON.stringify([op])));
    return [op];
  };
  for (const [fullBytes, limit] of [
    [100_000, DELTA_MAX_PATCH_BYTES],
    [400_001, 200_000],
    [8 * 1024 * 1024, DELTA_MAX_PATCH_CEILING_BYTES],
  ]) {
    assert.ok(serializeDelta(patchOf(limit), fullBytes, 1, 0), `${limit} of ${fullBytes} bytes is a delta`);
    assert.equal(serializeDelta(patchOf(limit + 1), fullBytes, 1, 0), null, `${limit + 1} of ${fullBytes} bytes is a full frame`);
  }
});

test('a 500-agent update that changes 20 % of the roster stays a delta', (t) => {
  const sessions = Array.from({ length: 500 }, (_, i) => ({
    sessionId: `agent-${i}`, lastActivity: i, lastMessage: 'm'.repeat(1_500), history: 'h'.repeat(3_000),
  }));
  const next = { sessions: sessions.map((row, i) => i % 5 ? row : { ...row, lastActivity: i + 1, lastMessage: 'n'.repeat(1_500) }) };
  const before = keyedBroadcastState({ sessions });
  const after = keyedBroadcastState(next);
  const full = JSON.stringify(next);
  const delta = serializeDelta(createJsonPatch(before, after), full, 1, 0);
  assert.ok(delta, 'the update must not fall back to a full frame');
  assert.ok(Buffer.byteLength(delta) > DELTA_MAX_PATCH_BYTES);
  assert.deepEqual(applyPatch(before, JSON.parse(delta).patch), structuredClone(after));
  t.diagnostic(`${Buffer.byteLength(delta)} delta bytes for ${Buffer.byteLength(full)} full bytes`);
});

test('v2 keyed updates reconstruct the full roster and survive fresh resync baselines', async (t) => {
  const home = makeTempDir('claudeville-server-wire-');
  const originalHome = process.env.HOME;
  const originalGit = process.env.CLAUDEVILLE_DISABLE_GIT_ENRICHMENT;
  const originalNow = Date.now;
  let now = 1_800_000_000_000;
  process.env.HOME = home;
  process.env.CLAUDEVILLE_DISABLE_GIT_ENRICHMENT = '1';
  Date.now = () => now;
  require('../../claudeville/services/usageQuota.js')._test.resetQuotaCache();
  const registry = require('../../claudeville/adapters/index.js');
  let rows = [
    { sessionId: 'claude-slash/id', lastActivity: now, lastMessage: 'first' },
    { sessionId: 'claude-tilde~id', lastActivity: now - 10, lastMessage: 'second' },
  ];
  for (const adapter of registry.adapters) {
    adapter.isAvailable = () => adapter.provider === 'claude';
    adapter.getActiveSessions = () => rows.map(row => ({ ...row, provider: 'claude', turnState: 'working' }));
    adapter.invalidateCachesForDirty = () => {};
  }
  registry.adapters.find(adapter => adapter.provider === 'claude').getTeams = () => [];
  const runtime = require('../../claudeville/server.js');
  const wire = runtime._wireTest;
  const modern = new Socket();
  const peer = new Socket();
  const legacy = new Socket();
  wire.wsClients.add(modern);
  wire.wsClients.add(peer);
  wire.wsClients.add(legacy);
  wire.handleTextMessage(modern, JSON.stringify({ type: 'hello', deltas: true, deltaVersion: 2 }));
  wire.handleTextMessage(peer, JSON.stringify({ type: 'hello', deltas: true, deltaVersion: 2 }));
  wire.handleTextMessage(legacy, JSON.stringify({ type: 'hello', deltas: true }));
  try {
    wire.sendInitialData(modern, { scanning: false });
    wire.sendInitialData(peer, { scanning: false });
    wire.sendInitialData(legacy, { scanning: false });
    wire.broadcastUpdate({ force: true, reason: 'test-baseline' });
    let previous = modern.messages.at(-1);
    let keyed = wire.keyedBroadcastState(coreState(previous));

    const update = (nextRows) => {
      rows = nextRows;
      now += 300;
      wire.markProviderDataDirty({ provider: 'claude', kind: 'transcript', reason: 'fixture-append' }, null, { coalesce: false });
      wire.broadcastUpdate({ force: true, reason: 'test-transition' });
      const message = modern.messages.at(-1);
      assert.deepEqual(peer.messages.at(-1), message);
      const full = legacy.messages.at(-1);
      assert.equal(wire.serverPerf.lastBroadcastStateBytes, Buffer.byteLength(JSON.stringify(coreState(full))));
      assert.equal(full.type, 'update');
      assert.equal(full.seq, message.seq);
      assert.ok(message.seq > previous.seq);
      if (message.type === 'update-delta') {
        assert.equal(message.deltaVersion, 2);
        assert.equal(message.baseSeq, previous.seq);
        keyed = applyPatch(keyed, message.patch);
        assert.deepEqual(reconstruct(keyed), coreState(full));
      } else {
        assert.equal(message.type, 'update');
        assert.deepEqual(coreState(message), coreState(full));
        keyed = wire.keyedBroadcastState(coreState(full));
      }
      previous = message;
      return message;
    };

    await t.test('reordering edits order rather than replacing another identity', () => {
      const message = update([{ ...rows[1], lastActivity: now + 1, lastMessage: 'changed second' }, rows[0]]);
      assert.equal(message.type, 'update-delta');
      assert.ok(message.patch.some(op => op.path === '/sessionOrder/0'));
      assert.ok(message.patch.some(op => op.path === '/sessionsById/claude-tilde~0id/lastMessage'));
      assert.equal(message.patch.some(op => op.path.startsWith('/sessions/')), false);
    });

    await t.test('additions, removals and escaped identities preserve exact full content', () => {
      const message = update([{ ...rows[0], lastActivity: now + 1 }, { sessionId: 'claude-new/id~', lastActivity: now, lastMessage: 'new' }]);
      assert.equal(message.type, 'update-delta');
      assert.ok(message.patch.some(op => op.op === 'remove' && op.path === '/sessionsById/claude-slash~1id'));
      assert.ok(message.patch.some(op => op.op === 'add' && op.path === '/sessionsById/claude-new~1id~0'));
    });

    await t.test('a resync publishes the retained rows under a fresh sequence and the next scan patches it', () => {
      const retained = coreState(legacy.messages.at(-1));
      rows = rows.map((row, index) => ({ ...row, lastMessage: `resync ${index}` }));
      now += 300;
      wire.markProviderDataDirty({ provider: 'claude', kind: 'transcript', reason: 'resync-append' }, null, { coalesce: false });
      wire.handleTextMessage(modern, JSON.stringify({ type: 'resync' }));
      const fresh = modern.messages.at(-1);
      assert.equal(fresh.type, 'init');
      assert.ok(fresh.seq > previous.seq);
      assert.deepEqual(coreState(fresh), retained, 'a resync never waits on a transcript scan');
      assert.equal(fresh.scanning, true);
      assert.equal(fresh.staleAt, now);
      for (const recipient of [peer, legacy]) {
        const replacement = recipient.messages.at(-1);
        assert.equal(replacement.type, 'update');
        assert.equal(replacement.seq, fresh.seq);
        assert.deepEqual(coreState(replacement), coreState(fresh));
      }
      previous = fresh;
      keyed = wire.keyedBroadcastState(coreState(fresh));
      const refreshed = update(rows);
      assert.equal(refreshed.type, 'update-delta');
      assert.equal(refreshed.baseSeq, fresh.seq);
      assert.equal(refreshed.scanning, false);
      assert.equal(refreshed.staleAt, null);
      assert.equal(legacy.messages.at(-1).sessions[0].lastMessage, 'resync 0');
      const framesAfterResync = modern.messages.length;
      wire.broadcastUpdate({ force: true, reason: 'unchanged-after-resync' });
      assert.equal(modern.messages.length, framesAfterResync, 'The refreshed baseline must not trigger an unchanged update');
      const next = update(rows.map((row, index) => ({ ...row, lastMessage: `after resync ${index}` })));
      assert.equal(next.type, 'update-delta');
      assert.equal(next.baseSeq, refreshed.seq);
    });

    await t.test('a fresh resync restarts an already-due full snapshot floor', () => {
      now += wire.DELTA_SNAPSHOT_INTERVAL_MS;
      wire.handleTextMessage(modern, JSON.stringify({ type: 'resync' }));
      const fresh = modern.messages.at(-1);
      assert.equal(fresh.type, 'init');
      assert.equal(fresh.scanning, false);
      assert.ok(fresh.seq > previous.seq);
      assert.equal(peer.messages.at(-1).type, 'update');
      assert.equal(peer.messages.at(-1).seq, fresh.seq);
      previous = fresh;
      keyed = wire.keyedBroadcastState(coreState(fresh));
      const next = update(rows.map((row, index) => ({ ...row, lastMessage: `new floor ${index}` })));
      assert.equal(next.type, 'update-delta');
      assert.equal(next.baseSeq, fresh.seq);
    });

    await t.test('a resync keeps the known roster until a completed scan retires it for every peer', () => {
      const preservedRows = rows;
      rows = [];
      now += 300 + wire.RESYNC_FRESH_WINDOW_MS;
      wire.markProviderDataDirty({ provider: 'claude', kind: 'transcript', reason: 'empty-resync' }, null, { coalesce: false });
      wire.handleTextMessage(modern, JSON.stringify({ type: 'resync' }));
      const kept = modern.messages.at(-1);
      assert.equal(kept.type, 'init');
      assert.ok(kept.seq > previous.seq);
      assert.equal(kept.sessions.length, preservedRows.length);
      assert.equal(kept.scanning, true);
      for (const socket of [peer, legacy]) assert.deepEqual(socket.messages.at(-1), { ...kept, type: 'update' });
      previous = kept;
      keyed = wire.keyedBroadcastState(coreState(kept));
      const emptied = update([]);
      const empty = legacy.messages.at(-1);
      assert.equal(emptied.baseSeq ?? kept.seq, kept.seq);
      assert.deepEqual(empty.sessions, []);
      assert.equal(empty.scanning, false);
      rows = preservedRows.map(row => ({ ...row, lastMessage: 'recovered resync' }));
      now += 300 + wire.RESYNC_FRESH_WINDOW_MS;
      wire.markProviderDataDirty({ provider: 'claude', kind: 'transcript', reason: 'returned' });
      wire.handleTextMessage(modern, JSON.stringify({ type: 'resync' }));
      const recovered = modern.messages.at(-1);
      assert.equal(recovered.scanning, true);
      assert.ok(recovered.seq > empty.seq);
      assert.deepEqual(recovered.sessions, []);
      previous = recovered;
      keyed = wire.keyedBroadcastState(coreState(recovered));
      const next = update(rows.map(row => ({ ...row, lastMessage: 'after recovered resync' })));
      assert.equal(next.baseSeq ?? recovered.seq, recovered.seq);
      assert.equal(next.scanning, false);
      assert.equal(legacy.messages.at(-1).sessions[0].lastMessage, 'after recovered resync');
    });

    await t.test('SV-3: rapid resyncs collect nothing, share one sequence and still converge on a genuine gap', () => {
      const adapter = registry.adapters.find(candidate => candidate.provider === 'claude');
      const collect = adapter.getActiveSessions;
      let collects = 0;
      adapter.getActiveSessions = (...args) => {
        collects += 1;
        return collect(...args);
      };
      try {
        now += wire.RESYNC_FRESH_WINDOW_MS;
        rows = rows.map((row, index) => ({ ...row, lastMessage: `burst ${index}` }));
        now += 300;
        wire.markProviderDataDirty({ provider: 'claude', kind: 'transcript', reason: 'burst-append' }, null, { coalesce: false });
        wire.handleTextMessage(modern, JSON.stringify({ type: 'resync' }));
        const fresh = modern.messages.at(-1);
        assert.equal(fresh.type, 'init');
        assert.equal(fresh.scanning, true);
        assert.notEqual(fresh.sessions[0].lastMessage, 'burst 0');
        assert.equal(collects, 0, 'a resync never collects inline');
        const peerFramesAfterFresh = peer.messages.length;
        const baselineSeq = fresh.seq;
        // A second resync inside the window, with fresh dirty state behind it,
        // is answered by the canonical snapshot: no new sequence, no peer frames.
        rows = rows.map((row, index) => ({ ...row, lastMessage: `burst again ${index}` }));
        now += 300;
        wire.markProviderDataDirty({ provider: 'claude', kind: 'transcript', reason: 'burst-append-2' }, null, { coalesce: false });
        wire.handleTextMessage(modern, JSON.stringify({ type: 'resync' }));
        const throttled = modern.messages.at(-1);
        assert.equal(throttled.type, 'init');
        assert.equal(throttled.seq, baselineSeq, 'the shared snapshot keeps the canonical sequence');
        assert.equal(throttled.scanning, true);
        assert.equal(collects, 0, 'two rapid resyncs produce no collect');
        assert.equal(peer.messages.length, peerFramesAfterFresh, 'peers are not re-framed for the burst');
        previous = throttled;
        keyed = wire.keyedBroadcastState(coreState(throttled));
        // The dirty state behind the throttled serve still reaches everyone,
        // and a resync past the window republishes (watchdog path).
        const next = update(rows.map(row => ({ ...row, lastMessage: 'after burst' })));
        assert.ok(next.seq > throttled.seq);
        assert.equal(collects, 1);
        now += wire.RESYNC_FRESH_WINDOW_MS;
        wire.handleTextMessage(modern, JSON.stringify({ type: 'resync' }));
        const recovered = modern.messages.at(-1);
        assert.equal(collects, 1, 'a clean resync has nothing to collect');
        assert.ok(recovered.seq > next.seq, 'a resync past the window supersedes the failed delta');
        assert.equal(recovered.sessions[0].lastMessage, 'after burst');
        assert.equal(recovered.scanning, false);
        previous = recovered;
        keyed = wire.keyedBroadcastState(coreState(recovered));
      } finally {
        adapter.getActiveSessions = collect;
      }
    });

    await t.test('a resync requested during a provider scan cannot replace the roster with an unavailable collect', () => {
      const adapter = registry.adapters.find(candidate => candidate.provider === 'claude');
      const collect = adapter.getActiveSessions;
      // Age past the resync fresh window so the re-entrant resync below takes
      // the publishing path this subtest exercises.
      now += wire.RESYNC_FRESH_WINDOW_MS;
      const baseline = coreState(legacy.messages.at(-1));
      const peerFrames = peer.messages.length;
      const baselineSeq = previous.seq;
      let stale;
      adapter.getActiveSessions = (...args) => {
        wire.handleTextMessage(modern, JSON.stringify({ type: 'resync' }));
        stale = modern.messages.at(-1);
        assert.equal(stale.type, 'init');
        assert.equal(stale.seq, baselineSeq);
        assert.deepEqual(coreState(stale), baseline);
        assert.equal(stale.scanning, true);
        assert.equal(peer.messages.length, peerFrames);
        return collect(...args);
      };
      try {
        const resumed = update(rows.map(row => ({ ...row, lastMessage: 'scan completed after resync' })));
        assert.ok(stale, 'The fixture must request resync while collection is in progress');
        assert.equal(resumed.type, 'update-delta');
        assert.equal(resumed.scanning, false);
        assert.ok(resumed.seq > stale.seq);
        assert.equal(legacy.messages.at(-1).sessions[0].lastMessage, 'scan completed after resync');
      } finally {
        adapter.getActiveSessions = collect;
      }
    });

    await t.test('missing or duplicate identities force full and reestablish a safe baseline', () => {
      for (const invalidRows of [
        [{ lastActivity: now, lastMessage: 'missing' }],
        [{ sessionId: '', lastActivity: now, lastMessage: 'empty' }],
        [{ sessionId: 'duplicate', lastActivity: now }, { sessionId: 'duplicate', lastActivity: now - 1 }],
      ]) {
        assert.equal(update(invalidRows).type, 'update');
        assert.equal(keyed, null);
        assert.equal(update([{ sessionId: 'restored', lastActivity: now, lastMessage: 'valid' }]).type, 'update');
        assert.equal(update([{ ...rows[0], lastMessage: 'valid changed' }]).type, 'update-delta');
      }
    });

    await t.test('large patches and the snapshot floor fall back to full updates', () => {
      const detail = Object.fromEntries(Array.from({ length: 600 }, (_, index) => [`field${index}`, index]));
      update([{ sessionId: 'large', lastActivity: now, detail }]);
      const changed = Object.fromEntries(Object.entries(detail).map(([key, value]) => [key, value + 1]));
      assert.equal(update([{ sessionId: 'large', lastActivity: now, detail: changed }]).type, 'update');
      now += wire.DELTA_SNAPSHOT_INTERVAL_MS;
      assert.equal(update([{ ...rows[0], lastMessage: 'snapshot floor' }]).type, 'update');
    });

    await t.test('a patch below the operation limit still falls back to full when its encoding is larger', () => {
      const detail = Object.fromEntries(Array.from({ length: 40 }, (_, index) => [`field${index}`, index]));
      update([{ sessionId: 'patch-size', lastActivity: now, detail }]);
      const changed = Object.fromEntries(Object.entries(detail).map(([key, value]) => [key, value + 1]));
      const message = update([{ ...rows[0], detail: changed }]);
      assert.equal(message.type, 'update');
      assert.deepEqual(message.sessions[0].detail, changed);
    });

    await t.test('a new field across 40 git events stays within the delta budget and round-trips', (t) => {
      const previousWindow = globalThis.window;
      globalThis.window = { location: { protocol: 'http:', host: 'fixture.invalid' } };
      const client = new WebSocketClient();
      const snapshots = [];
      const unsubscribe = eventBus.on('ws:update', snapshot => snapshots.push(snapshot));
      t.after(() => {
        unsubscribe();
        client.disconnect();
        if (previousWindow === undefined) delete globalThis.window;
        else globalThis.window = previousWindow;
      });
      const sessionId = rows[0].sessionId;
      const events = Array.from({ length: 40 }, (_, index) => ({
        id: `commit-${index}`,
        type: 'commit',
        project: '/fixture/wire',
        ...Object.fromEntries(Array.from({ length: 16 }, (_, field) => [`field${field}`, index * 100 + field])),
      }));
      const publish = gitEvents => update(rows.map(row => row.sessionId === sessionId ? { ...row, gitEvents } : row));
      const decode = snapshot => rehydrateGitEvents(
        snapshot.sessions.find(row => row.sessionId === sessionId).gitEvents,
        gitEventWireFrom(snapshot),
      );
      publish(events);
      const baseline = legacy.messages.at(-1);
      client._handleMessage(baseline);
      assert.deepEqual(decode(baseline), events);

      // The alphabetically first field shifts 16 positional values and the
      // dictionary field indexes, while the same 40 event IDs stay in place.
      const extended = events.map(event => ({ ...event, annotation: 'observed by the replay' }));
      const delta = publish(extended);
      const full = legacy.messages.at(-1);
      assert.equal(delta.type, 'update-delta');
      t.diagnostic(`40 events, ${delta.patch.length} patch operations, limit ${DELTA_MAX_PATCH_OPS}`);
      assert.ok(delta.patch.length <= DELTA_MAX_PATCH_OPS);
      assert.ok(delta.patch.some(op => op.op === 'replace' && op.path === '/gitEventsById'));

      client._handleMessage(delta);
      const patched = snapshots.at(-1);
      assert.equal(patched.changes.shared, true);
      assert.deepEqual(decode(patched), extended);
      assert.deepEqual(decode(full), extended);
      assert.deepEqual(decode(baseline), events);

      const edited = [{ ...extended[0], field0: -1 }, ...extended.slice(1)];
      const smallDelta = publish(edited);
      assert.equal(smallDelta.type, 'update-delta');
      const gitOps = smallDelta.patch.filter(op => op.path.startsWith('/gitEvent'));
      assert.deepEqual(gitOps.map(op => op.op), ['replace']);
      assert.match(gitOps[0].path, /^\/gitEventsById\/commit-0\//);
      client._handleMessage(smallDelta);
      assert.deepEqual(decode(snapshots.at(-1)), edited);
    });

    await t.test('two numeric git-event edits stay granular beside an unchanged CJK label', () => {
      const sessionId = rows[0].sessionId;
      const event = { id: 'commit-cjk', type: 'commit', label: '界'.repeat(35), additions: 1, deletions: 2 };
      const publish = item => update(rows.map(row => row.sessionId === sessionId ? { ...row, gitEvents: [item] } : row));
      publish(event);
      const edited = { ...event, additions: 3, deletions: 4 };
      const delta = publish(edited);
      assert.equal(delta.type, 'update-delta');
      const full = legacy.messages.at(-1);
      const gitOps = delta.patch.filter(op => op.path.startsWith('/gitEvent'));
      assert.deepEqual(gitOps, [
        { op: 'replace', path: '/gitEventsById/commit-cjk/1', value: 3 },
        { op: 'replace', path: '/gitEventsById/commit-cjk/2', value: 4 },
      ]);
      assert.deepEqual(rehydrateGitEvents(full.sessions.find(row => row.sessionId === sessionId).gitEvents, gitEventWireFrom(full)), [edited]);
    });

    await t.test('prototype-like identities remain ordinary keyed data', () => {
      const first = { ...coreState(legacy.messages.at(-1)), sessions: [{ sessionId: '__proto__', value: 1 }, { sessionId: 'constructor', value: 2 }] };
      const next = { ...first, sessions: [{ sessionId: 'constructor', value: 3 }, { sessionId: '__proto__', value: 4 }] };
      const patch = wire.createJsonPatch(wire.keyedBroadcastState(first), wire.keyedBroadcastState(next));
      assert.deepEqual(reconstruct(applyPatch(wire.keyedBroadcastState(first), patch)), next);
    });

    await t.test('SV-5: keyed arrays patch by key and rebuild the target exactly', () => {
      const result = (id, extra = {}) => ({ id, tool: 'Bash', detail: `run ${id}`, exitCode: 0, completedAt: 1, ...extra });
      const base = { sessionsById: { a: { lastResults: ['r5', 'r4', 'r3', 'r2', 'r1'].map(id => result(id)) } }, sessionOrder: ['a', 'b', 'c', 'd'] };
      const shifted = { sessionsById: { a: { lastResults: ['r6', 'r5', 'r4', 'r3', 'r2'].map(id => result(id)) } }, sessionOrder: ['d', 'a', 'b', 'c'] };
      const patch = wire.createJsonPatch(base, shifted);
      assert.deepEqual(applyPatch(base, patch), shifted);
      const opsAt = prefix => patch.filter(op => op.path.startsWith(prefix)).map(op => op.op).sort();
      assert.deepEqual(opsAt('/sessionsById/a/lastResults'), ['add', 'remove'], 'a new result is one insert and one removal');
      assert.deepEqual(opsAt('/sessionOrder'), ['add', 'remove'], 'a session moving to the front is one move');
      // Any reorder, insertion, removal or in-place change (duplicate keys
      // fall back to the index-wise diff) rebuilds the target exactly.
      let seed = 7;
      const random = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
      const keys = () => Array.from({ length: 8 }, (_, index) => `k${index}`)
        .filter(() => random() < 0.6).sort(() => random() - 0.5)
        .concat(random() < 0.1 ? ['k0'] : []);
      for (let round = 0; round < 400; round++) {
        const strings = random() < 0.5;
        const items = list => list.map(key => (strings ? key : { id: key, value: Math.floor(random() * 3) }));
        const before = { list: items(keys()) };
        const after = { list: items(keys()) };
        assert.deepEqual(applyPatch(before, wire.createJsonPatch(before, after)), after, `round ${round}`);
      }
    });

    await t.test('unnegotiated and non-exact hello versions receive full updates only', () => {
      const unsupported = new Socket();
      wire.wsClients.add(unsupported);
      wire.sendInitialData(unsupported, { scanning: false });
      const hellos = [
        null,
        { type: 'hello', deltas: true, deltaVersion: 1 },
        { type: 'hello', deltas: true, deltaVersion: 3 },
        { type: 'hello', deltas: true, deltaVersion: '2' },
        { type: 'hello', deltas: false, deltaVersion: 2 },
      ];
      for (const [index, hello] of hellos.entries()) {
        if (hello) wire.handleTextMessage(unsupported, JSON.stringify(hello));
        assert.equal(update([{ ...rows[0], lastMessage: `unsupported hello ${index}` }]).type, 'update-delta');
        const message = unsupported.messages.at(-1);
        assert.equal(message.type, 'update');
        assert.deepEqual(coreState(message), coreState(legacy.messages.at(-1)));
      }
      assert.equal(unsupported.messages.some(message => message.type === 'update-delta'), false);
      wire.wsClients.delete(unsupported);
    });

    await t.test('EN-4: every full frame carries the server identity; deltas do not', () => {
      const identity = wire.SERVER_IDENTITY;
      const pkg = JSON.parse(fs.readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));
      assert.equal(identity.version, pkg.version);
      assert.match(identity.bootId, /^[0-9a-f]{16}$/);
      const fulls = [...modern.messages, ...legacy.messages].filter(message => message.type === 'init' || message.type === 'update');
      assert.ok(fulls.some(message => message.type === 'init') && fulls.some(message => message.type === 'update'));
      for (const message of fulls) assert.deepEqual(message.server, identity);
      const deltas = modern.messages.filter(message => message.type === 'update-delta');
      assert.ok(deltas.length > 0);
      for (const message of deltas) assert.equal(Object.hasOwn(message, 'server'), false);
    });

    await t.test('VB-8: a resync whose new baseline fails is answered with the retained baseline', () => {
      const adapter = registry.adapters.find(candidate => candidate.provider === 'claude');
      const getTeams = adapter.getTeams;
      const retained = legacy.messages.at(-1);
      const frames = modern.messages.length;
      const peerFrames = peer.messages.length;
      const warn = console.warn;
      now += wire.RESYNC_FRESH_WINDOW_MS;
      adapter.getTeams = () => { throw new Error('teams unreadable'); };
      console.warn = () => {};
      try {
        wire.handleTextMessage(modern, JSON.stringify({ type: 'resync' }));
      } finally {
        adapter.getTeams = getTeams;
        console.warn = warn;
      }
      assert.equal(modern.messages.length, frames + 1, 'a failed resync is answered, not swallowed');
      const reply = modern.messages.at(-1);
      assert.equal(reply.type, 'init');
      assert.equal(reply.seq, retained.seq, 'the retained canonical sequence');
      assert.deepEqual(coreState(reply), coreState(retained));
      assert.equal(reply.scanning, true, 'the reply says it may be stale');
      assert.deepEqual(reply.server, wire.SERVER_IDENTITY);
      assert.equal(peer.messages.length, peerFrames, 'peers keep their baseline');
      wire.handleTextMessage(modern, JSON.stringify({ type: 'resync' }));
      previous = modern.messages.at(-1);
      assert.ok(previous.seq > reply.seq, 'the failed attempt did not consume the fresh window');
      keyed = wire.keyedBroadcastState(coreState(previous));
      const next = update(rows.map(row => ({ ...row, lastMessage: 'after a failed resync' })));
      assert.equal(next.type, 'update-delta');
      assert.equal(next.scanning, false);
      assert.equal(legacy.messages.at(-1).sessions[0].lastMessage, 'after a failed resync');
    });

    await t.test('a draining delta client resumes from the newest canonical snapshot and latest controls', () => {
      const slow = new Socket();
      wire.wsClients.add(slow);
      wire.sendInitialData(slow, { scanning: false });
      wire.handleTextMessage(slow, JSON.stringify({ type: 'hello', deltas: true, deltaVersion: 2 }));
      slow.blockWrites = true;
      const accepted = update(rows.map(row => ({ ...row, lastMessage: 'accepted before drain' })));
      assert.equal(accepted.type, 'update-delta');
      assert.deepEqual(slow.messages.at(-1), accepted, 'a write returning false was accepted by the socket');
      const frames = slow.messages.length;

      const firstSkipped = update(rows.map(row => ({ ...row, lastMessage: 'first missed delta' })));
      wire.handleTextMessage(slow, '{"type":"ping"}');
      wire.sendInitialData(slow, { scanning: false });
      wire.wsSend(slow, { type: 'focus-external-result', ok: false });
      assert.equal(firstSkipped.type, 'update-delta');
      const nextSkipped = update([...rows, { sessionId: 'while-draining', lastActivity: now }]);
      assert.equal(nextSkipped.type, 'update-delta');
      wire.handleTextMessage(slow, '{"type":"ping"}');
      wire.sendInitialData(slow, { scanning: false });
      wire.wsSend(slow, { type: 'focus-external-result', ok: true });
      const pongAt = now;

      assert.equal(slow.messages.length, frames);
      slow.emit('drain');
      assert.deepEqual(slow.messages.slice(frames), [{ type: 'pong', timestamp: pongAt }]);
      const latest = update(rows.map(row => ({ ...row, lastMessage: 'newest while draining again' })));
      assert.equal(latest.type, 'update-delta');
      slow.blockWrites = false;
      slow.emit('drain');
      const [, focusResult, full] = slow.messages.slice(frames);
      assert.deepEqual(slow.messages.slice(frames).map(message => message.type), ['pong', 'focus-external-result', 'update']);
      assert.deepEqual(focusResult, { type: 'focus-external-result', ok: true });
      assert.equal(full.seq, latest.seq);
      assert.deepEqual(full, legacy.messages.at(-1));

      const resumed = update(rows.map(row => ({ ...row, lastMessage: 'resumed deltas' })));
      assert.deepEqual(slow.messages.at(-1), resumed);
      assert.equal(resumed.baseSeq, full.seq);
      assert.deepEqual(reconstruct(applyPatch(wire.keyedBroadcastState(coreState(full)), resumed.patch)),
        coreState(legacy.messages.at(-1)));
      wire.wsClients.delete(slow);
    });

    await t.test('unchanged sessions still clear a provisional init, including during backpressure', () => {
      const slow = new Socket();
      wire.wsClients.add(slow);
      slow.blockWrites = true;
      wire.sendInitialData(slow, { scanning: false });
      const missed = update(rows.map(row => ({ ...row, lastMessage: 'before the provisional init' })));
      wire.sendInitialData(slow, { scanning: true, staleAt: now });
      slow.blockWrites = false;
      slow.emit('drain');
      assert.equal(slow.messages.length, 2, 'a skipped update supersedes the queued init');
      const [, recovery] = slow.messages;
      assert.equal(recovery.type, 'update');
      assert.equal(recovery.seq, missed.seq);
      assert.equal(recovery.scanning, true);
      assert.equal(recovery.staleAt, now);

      slow.blockWrites = true;
      wire.handleTextMessage(slow, '{"type":"ping"}');
      wire.broadcastUpdate({ reason: 'scan-complete' });
      assert.equal(slow.messages.at(-1).type, 'pong');
      const cleared = modern.messages.at(-1);
      assert.equal(cleared.type, 'update-delta');
      assert.deepEqual(cleared.patch, []);
      assert.equal(cleared.scanning, false);
      assert.equal(cleared.staleAt, null);
      slow.blockWrites = false;
      slow.emit('drain');
      const full = slow.messages.at(-1);
      assert.equal(full.type, 'update');
      assert.ok(full.seq > recovery.seq);
      assert.equal(full.scanning, false);
      assert.equal(full.staleAt, null);
      assert.deepEqual(coreState(full), coreState(recovery));
      const frames = slow.messages.length;
      wire.broadcastUpdate({ reason: 'still-unchanged' });
      assert.equal(slow.messages.length, frames);
      wire.wsClients.delete(slow);
    });

    await t.test('an undrained snapshot over 1 MiB survives later broadcasts and recovers on drain', () => {
      previous = modern.messages.at(-1);
      const slow = new Socket();
      wire.wsClients.add(slow);
      wire.handleTextMessage(slow, JSON.stringify({ type: 'hello', deltas: true, deltaVersion: 2 }));
      slow.blockWrites = true;
      wire.sendInitialData(slow, { scanning: false });
      const skipped = wire.serverPerf.skippedWrites;
      for (const bytes of [1024 * 1024 + 1, 2.3 * 1024 * 1024, WS_BACKPRESSURE_BYTES + 1, WS_MAX_BUFFERED_BYTES]) {
        slow.writableLength = bytes;
        update(rows.map(row => ({ ...row, lastMessage: `buffered ${bytes}` })));
        assert.equal(wire.wsClients.has(slow), true, `${bytes} buffered bytes keep the socket`);
        assert.equal(slow.writable, true);
      }
      assert.equal(wire.serverPerf.skippedWrites, skipped + 4);
      assert.equal(slow.messages.length, 1, 'broadcasts coalesce instead of queueing');
      slow.writableLength = 0;
      slow.blockWrites = false;
      slow.emit('drain');
      assert.equal(slow.messages.length, 2);
      assert.deepEqual(slow.messages.at(-1), legacy.messages.at(-1));
      const resumed = update(rows.map(row => ({ ...row, lastMessage: 'after the large frame' })));
      assert.deepEqual(slow.messages.at(-1), resumed);
      assert.equal(resumed.type, 'update-delta');
      wire.wsClients.delete(slow);
    });

    await t.test('a socket that never drains is dropped by the heartbeat after the stall timeout', () => {
      const stalled = new Socket();
      const recovering = new Socket();
      for (const socket of [stalled, recovering]) {
        wire.wsClients.add(socket);
        socket.blockWrites = true;
        wire.sendInitialData(socket, { scanning: false });
      }
      wire.heartbeatTick(now);
      wire.heartbeatTick(now + WS_DRAIN_STALL_MS - 1);
      assert.equal(wire.wsClients.has(stalled), true);
      // A drain that ends in another blocked write is progress, not a stall.
      now += WS_DRAIN_STALL_MS - 1;
      update(rows.map(row => ({ ...row, lastMessage: 'during the stall' })));
      recovering.emit('drain');
      now += 1;
      wire.heartbeatTick(now);
      assert.equal(wire.wsClients.has(stalled), false);
      assert.equal(stalled.destroyed, true, 'its buffered frame is released');
      assert.equal(wire.wsClients.has(recovering), true);
      // A process pause says nothing about the peer.
      wire.heartbeatTick(now + 10 * WS_DRAIN_STALL_MS);
      assert.equal(wire.wsClients.has(recovering), true);
      wire.heartbeatTick(now + 11 * WS_DRAIN_STALL_MS);
      assert.equal(wire.wsClients.has(recovering), false);
      for (const socket of [modern, peer, legacy]) delete socket._cvLastSeen;
    });

    await t.test('a draining socket closes only above the hard byte ceiling', () => {
      const slow = new Socket();
      wire.wsClients.add(slow);
      slow.blockWrites = true;
      wire.handleTextMessage(slow, '{"type":"ping"}');
      slow.writableLength = WS_MAX_BUFFERED_BYTES;
      wire.handleTextMessage(slow, '{"type":"ping"}');
      assert.equal(slow.writable, true);
      slow.writableLength++;
      wire.handleTextMessage(slow, '{"type":"ping"}');
      assert.equal(slow.destroyed, true);
      assert.equal(wire.wsClients.has(slow), false);
      slow.emit('drain');
      assert.equal(slow.messages.length, 1, 'closing discards the pending controls');
    });

    await t.test('upgrade errors are contained and early split hello survives the write callback', tt => {
      const host = 'localhost:4000';
      const request = {
        method: 'GET',
        url: '/ws',
        headers: {
          host,
          origin: `http://${host}`,
          upgrade: 'websocket',
          connection: 'Upgrade',
          'sec-websocket-version': '13',
          'sec-websocket-key': Buffer.alloc(16).toString('base64'),
        },
      };
      for (const [status, override] of [
        [403, { headers: { ...request.headers, origin: 'http://example.test' } }],
        [404, { url: '/other' }],
        [421, { headers: { ...request.headers, host: 'example.test' } }],
        [400, { headers: { ...request.headers, 'sec-websocket-key': 'bad' } }],
      ]) {
        const rejected = new Socket();
        let response;
        rejected.end = headers => { response = headers; };
        wire.handleWebSocketUpgrade({ ...request, ...override }, rejected);
        assert.ok(response.startsWith('HTTP/1.1 ' + status));
        rejected.emit('error', Object.assign(new Error('reset'), { code: 'ECONNRESET' }));
        assert.equal(rejected.destroyed, true);
        assert.equal(wire.wsClients.has(rejected), false);
      }

      const early = new Socket();
      let complete;
      early.write = (_response, callback) => {
        assert.equal(early._cvDeltaVersion, null);
        complete = callback;
      };
      const hello = Buffer.from(JSON.stringify({ type: 'hello', deltas: true, deltaVersion: 2 }));
      const masked = Buffer.concat([Buffer.from([0x81, 0x80 | hello.length, 0, 0, 0, 0]), hello]);
      wire.handleWebSocketUpgrade(request, early, masked.subarray(0, 10));
      early.emit('data', masked.subarray(10));
      early.write = Socket.prototype.write;
      complete();
      assert.equal(early._cvDeltaVersion, 2);
      assert.equal(early.messages[0].type, 'init');
      early.emit('close');

      // Both the upgrade head and subsequent data can precede registration.
      now += 6_000;
      const joining = new Socket();
      const peerCount = peer.messages.length;
      const resync = Buffer.from('{"type":"resync"}');
      const requestFrame = Buffer.concat([Buffer.from([0x81, 0x80 | resync.length, 0, 0, 0, 0]), resync]);
      joining.write = (frame, callback) => {
        if (callback) complete = callback;
        else return Socket.prototype.write.call(joining, frame);
      };
      wire.handleWebSocketUpgrade(request, joining, Buffer.from(requestFrame));
      joining.emit('data', requestFrame);
      assert.deepEqual(joining.messages, []);
      complete();
      assert.deepEqual(joining.messages.map(message => message.type), ['init']);
      assert.equal(joining.messages[0].seq, early.messages[0].seq);
      assert.equal(peer.messages.length, peerCount);
      joining.emit('close');

      const socket = new Socket();
      let finishUpgrade;
      socket.write = (headers, callback) => { finishUpgrade = callback; };
      wire.handleWebSocketUpgrade(request, socket);
      finishUpgrade(new Error('upgrade write failed'));
      assert.equal(socket.destroyed, true);
      assert.equal(wire.wsClients.has(socket), false);

      tt.mock.timers.enable({ apis: ['setTimeout'] });
      const halfClosed = new Socket();
      halfClosed.write = socket.write;
      wire.handleWebSocketUpgrade(request, halfClosed, Buffer.from([0x88, 0x80, 0, 0, 0, 0]));
      finishUpgrade();
      assert.equal(wire.wsClients.has(halfClosed), false);
      assert.equal(halfClosed._cvFrameBuffer, null);
      halfClosed.emit('data', Buffer.alloc(512 * 1024));
      assert.equal(halfClosed._cvFrameBuffer, null);
      assert.equal(halfClosed.destroyed, false);
      tt.mock.timers.tick(2_000);
      assert.equal(halfClosed.destroyed, true);

      const closed = new Socket();
      closed.write = socket.write;
      wire.handleWebSocketUpgrade(request, closed);
      closed.destroy();
      finishUpgrade();
      assert.equal(wire.wsClients.has(closed), false);
      closed.write = () => assert.fail('wrote to an already destroyed socket');
      wire.handleWebSocketUpgrade(request, closed);
    });

    await t.test('EN-9: a heartbeat after a process pause refreshes every socket instead of closing it', () => {
      const sleeper = new Socket();
      wire.wsClients.add(sleeper);
      sleeper._cvLastSeen = now;
      wire.heartbeatTick(now);
      // The process slept 120 s: the next tick runs before any queued pong is read.
      const wake = now + 120_000;
      wire.heartbeatTick(wake);
      assert.equal(wire.wsClients.has(sleeper), true, 'a paused server must not stale-close its clients on wake');
      assert.equal(sleeper.writable, true);
      assert.equal(sleeper._cvLastSeen, wake);
      // Leave the shared sockets as they were: they keep no last-seen time.
      for (const socket of [modern, peer, legacy]) delete socket._cvLastSeen;
      // On-time ticks still close a client that stays silent past 90 s.
      for (const offset of [30_000, 60_000, 90_000]) {
        wire.heartbeatTick(wake + offset);
        assert.equal(wire.wsClients.has(sleeper), true, `still open ${offset / 1000}s after wake`);
      }
      wire.heartbeatTick(wake + 120_000);
      assert.equal(wire.wsClients.has(sleeper), false, 'a silent client is still closed after 90 s');
      assert.equal(sleeper.writable, false);
      for (const socket of [modern, peer, legacy]) assert.equal(wire.wsClients.has(socket), true);
    });

    assert.equal(legacy.messages.some(message => message.type === 'update-delta'), false);
  } finally {
    Date.now = originalNow;
    runtime.shutdownRuntime({ reason: 'wire-test', exitProcess: false });
    if (originalHome === undefined) delete process.env.HOME; else process.env.HOME = originalHome;
    if (originalGit === undefined) delete process.env.CLAUDEVILLE_DISABLE_GIT_ENRICHMENT; else process.env.CLAUDEVILLE_DISABLE_GIT_ENRICHMENT = originalGit;
    fs.rmSync(home, { recursive: true, force: true });
  }
});
