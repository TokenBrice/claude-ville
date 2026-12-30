import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { createRequire } from 'node:module';
import test from 'node:test';

import { makeTempDir } from './support/tmp.mjs';
import { FolioLayoutElement as MiniElement, installFolioGlobals, raster } from './support/dashboard-folio-dom.mjs';
import { startIsolatedServer } from '../smoke/support/isolated-server.mjs';
import { WsTestClient } from '../smoke/support/ws-test-client.mjs';
import { Agent } from '../../claudeville/src/domain/entities/Agent.js';
import { AgentManager } from '../../claudeville/src/application/AgentManager.js';
import { World } from '../../claudeville/src/domain/entities/World.js';
import { gitEventWireFrom, rehydrateGitEvents } from '../../claudeville/src/application/GitWireCodec.js';
import { ActivityPanel } from '../../claudeville/src/presentation/shared/ActivityPanel.js';

const require = createRequire(import.meta.url);
const {
  createPeerSync,
  loadPeerConfig,
  normalizePeerEntry,
  PEER_SYNC_DEFAULTS,
} = require('../../claudeville/services/peerSync.js');
const { createSpendJournal } = require('../../claudeville/services/spendJournal.js');
const { compactGitEventsForWire } = require('../../claudeville/adapters/gitEvents.js');

function writeJsonLines(filePath, records) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${records.map(r => JSON.stringify(r)).join('\n')}\n`);
}

function createClaudeFixture(home, { sessionId, projectName, message, toolName = 'Read' }) {
  const project = path.join(home, projectName);
  const claudeDir = path.join(home, '.claude');
  const encodedProject = project.replaceAll('/', '-');
  const projectDir = path.join(claudeDir, 'projects', encodedProject);
  const historyFile = path.join(claudeDir, 'history.jsonl');
  const sessionFile = path.join(projectDir, `${sessionId}.jsonl`);
  const now = Date.now();

  fs.mkdirSync(project, { recursive: true });
  fs.writeFileSync(path.join(project, 'demo.txt'), 'hello\n');

  writeJsonLines(historyFile, [{
    sessionId,
    agentId: null,
    agentType: 'main',
    model: 'claude-sonnet-4-5',
    project,
    timestamp: now,
    display: message,
  }]);
  writeJsonLines(sessionFile, [
    {
      type: 'user',
      sessionId,
      timestamp: new Date(now - 2_000).toISOString(),
      message: {
        role: 'user',
        content: [{ type: 'text', text: `Prompt for ${sessionId}` }],
      },
    },
    {
      type: 'assistant',
      sessionId,
      timestamp: new Date(now).toISOString(),
      message: {
        role: 'assistant',
        model: 'claude-sonnet-4-5',
        content: [
          {
            type: 'tool_use',
            id: `tool-${sessionId}`,
            name: toolName,
            input: { file_path: path.join(project, 'demo.txt') },
          },
          { type: 'text', text: message },
        ],
        usage: { input_tokens: 100, output_tokens: 40 },
      },
    },
  ]);

  return { project, historyFile, sessionFile };
}

function requestJson(port, pathname, { method = 'GET', body = null } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === null ? null : Buffer.from(JSON.stringify(body), 'utf8');
    const headers = { Host: `127.0.0.1:${port}` };
    if (payload) {
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = payload.length;
    }
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      method,
      path: pathname,
      headers,
    }, (res) => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve({ statusCode: res.statusCode, data: JSON.parse(text) });
      });
    });
    req.setTimeout(3_000, () => req.destroy(new Error(`timeout ${method} ${pathname}`)));
    req.on('error', reject);
    req.end(payload);
  });
}

async function waitFor(predicate, timeoutMs = 5_000, intervalMs = 40) {
  const deadline = Date.now() + timeoutMs;
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      const result = await predicate();
      if (result) return result;
    } catch (err) {
      lastError = err;
    }
    await new Promise(resolve => setTimeout(resolve, intervalMs));
  }
  throw lastError || new Error(`Condition not met within ${timeoutMs}ms`);
}

function startTcpForwarder(targetPort) {
  return new Promise((resolve, reject) => {
    const sockets = new Set();
    const proxy = net.createServer((client) => {
      const upstream = net.createConnection({ host: '127.0.0.1', port: targetPort });
      sockets.add(client);
      sockets.add(upstream);
      const cleanup = () => {
        sockets.delete(client);
        sockets.delete(upstream);
      };
      client.pipe(upstream);
      upstream.pipe(client);
      client.on('error', () => upstream.destroy());
      upstream.on('error', () => client.destroy());
      client.on('close', () => { upstream.destroy(); cleanup(); });
      upstream.on('close', () => { client.destroy(); cleanup(); });
    });
    proxy.once('error', reject);
    proxy.listen(0, '127.0.0.1', () => {
      resolve({
        port: proxy.address().port,
        close: () => new Promise((done) => {
          for (const s of sockets) s.destroy();
          proxy.close(() => done());
        }),
      });
    });
  });
}

test('loadPeerConfig enforces loopback-only URLs, bounds, and env/file precedence', () => {
  const warnings = [];
  const warn = (msg) => warnings.push(msg);

  // Reject non-loopback, https, credentials, paths, invalid ids, and local id.
  assert.equal(normalizePeerEntry({ id: 'mac', url: 'http://192.168.1.50:4000' }, { warn }), null);
  assert.equal(normalizePeerEntry({ id: 'mac', url: 'http://mac.local:4000' }, { warn }), null);
  assert.equal(normalizePeerEntry({ id: 'mac', url: 'https://127.0.0.1:4001' }, { warn }), null);
  assert.equal(normalizePeerEntry({ id: 'mac', url: 'http://user:pass@127.0.0.1:4001' }, { warn }), null);
  assert.equal(normalizePeerEntry({ id: 'mac', url: 'http://127.0.0.1:4001/api' }, { warn }), null);
  assert.equal(normalizePeerEntry({ id: 'local', url: 'http://127.0.0.1:4001' }, { warn }), null);
  assert.equal(normalizePeerEntry({ id: 'bad id!', url: 'http://127.0.0.1:4001' }, { warn }), null);
  assert.equal(normalizePeerEntry({ id: 'mac', url: 'http://127.0.0.1:4001', remotePort: 99999 }, { warn }), null);

  const valid = normalizePeerEntry({ id: 'Mac', label: 'Studio Mac', url: 'http://127.0.0.1:4001', remotePort: 4000 }, { warn });
  assert.deepEqual(valid, {
    id: 'mac',
    label: 'Studio Mac',
    hostname: '127.0.0.1',
    port: 4001,
    remotePort: 4000,
    hostHeader: '127.0.0.1:4000',
    originHeader: 'http://127.0.0.1:4000',
    url: 'http://127.0.0.1:4001',
  });

  // Shorthand CLAUDEVILLE_PEERS parsing + remotePort override.
  const shorthand = loadPeerConfig({
    env: { CLAUDEVILLE_PEERS: 'mac:Mac=http://127.0.0.1:4001|4000, box=http://localhost:4002' },
    warn,
  });
  assert.equal(shorthand.length, 2);
  assert.equal(shorthand[0].id, 'mac');
  assert.equal(shorthand[0].label, 'Mac');
  assert.equal(shorthand[0].remotePort, 4000);
  assert.equal(shorthand[1].id, 'box');
  assert.equal(shorthand[1].remotePort, 4002);

  // Explicit opt-out ignores peers file.
  const tmpDir = makeTempDir('cv-peer-cfg-');
  try {
    const filePath = path.join(tmpDir, 'peers.json');
    fs.writeFileSync(filePath, JSON.stringify({
      peers: [{ id: 'mac', label: 'Mac', url: 'http://127.0.0.1:4001', remotePort: 4000 }],
    }));
    assert.equal(loadPeerConfig({ env: { CLAUDEVILLE_PEERS: '' }, filePath, warn }).length, 0);
    assert.equal(loadPeerConfig({ env: { CLAUDEVILLE_PEERS: 'off' }, filePath, warn }).length, 0);
    assert.equal(loadPeerConfig({ env: {}, filePath, warn }).length, 1);

    // Cap at PEER_SYNC_DEFAULTS.maxPeers and drop duplicates.
    const many = Array.from({ length: PEER_SYNC_DEFAULTS.maxPeers + 3 }, (_, i) => ({
      id: `p${i}`,
      url: `http://127.0.0.1:${4100 + i}`,
    }));
    many.unshift({ id: 'p0', url: 'http://127.0.0.1:4099' });
    const capped = loadPeerConfig({ peers: many, warn });
    assert.equal(capped.length, PEER_SYNC_DEFAULTS.maxPeers);
    assert.equal(capped[0].port, 4099);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('mergeWithLocal stamps host, filters synthetic repos and nested remotes, and remaps ID collisions', async (t) => {
  const sampleEvent = {
    id: 'evt-mac-commit-1',
    type: 'commit',
    sha: 'abcdef123456',
    branch: 'feat/mac',
    label: 'Mac commit',
    repoRoot: '/Users/dev/app',
  };
  const compacted = compactGitEventsForWire([{
    sessionId: 'shared-id',
    provider: 'claude',
    project: '/Users/dev/app',
    gitEvents: [sampleEvent],
  }]);
  const mockServer = http.createServer((req, res) => {
    if (req.url === '/api/sessions') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        sessions: [
          {
            ...compacted.sessions[0],
            parentSessionId: null,
            lastActivity: Date.now(),
          },
          {
            sessionId: 'mac-child',
            provider: 'claude',
            parentSessionId: 'shared-id',
            rootSessionId: 'shared-id',
            supersedes: 'shared-id',
            project: '/Users/dev/app',
            gitEvents: [],
            lastActivity: Date.now(),
          },
          {
            sessionId: 'repo-placeholder',
            provider: 'git',
            agentType: 'repository',
            project: '/Users/dev/idle-repo',
          },
          {
            sessionId: 'transitive-remote',
            provider: 'claude',
            project: '/srv/other',
            host: { id: 'third', label: 'Third', remote: true },
          },
        ],
        gitEventFields: compacted.gitEventFields,
        gitEventStringTables: compacted.gitEventStringTables,
        gitEventsById: compacted.gitEventsById,
        collisions: [
          {
            kind: 'write-write',
            path: 'index.js',
            agents: ['shared-id', 'mac-child'],
            observations: [{ agentId: 'shared-id', path: 'index.js' }],
          },
        ],
      }));
      return;
    }
    if (req.url === '/api/teams') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        teams: [{ teamName: 'mac-crew', members: [{ agentId: 'agent-m1', name: 'M1', agentType: 'worker' }] }],
      }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise(resolve => mockServer.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => mockServer.close(() => resolve())));
  const port = mockServer.address().port;

  const peerSync = createPeerSync({
    peers: [{ id: 'mac', label: 'Mac', url: `http://127.0.0.1:${port}` }],
    log: () => {},
    warn: () => {},
  });
  t.after(() => peerSync.stop());

  assert.equal(await peerSync._test.pollNow('mac'), true);

  const localSessions = [{ sessionId: 'shared-id', provider: 'claude', project: '/home/dev/app', gitEvents: [] }];
  const merged = peerSync.mergeWithLocal(localSessions, []);

  // Synthetic repo & nested remote dropped; local kept; colliding remote namespaced.
  assert.equal(merged.sessions.length, 3);
  assert.equal(merged.sessions[0].sessionId, 'shared-id');
  assert.equal(merged.sessions[0].host, undefined);

  const remappedLead = merged.sessions.find(s => s.sessionId === 'peer:mac:shared-id');
  assert.ok(remappedLead, 'colliding remote session must be namespaced');
  assert.deepEqual(remappedLead.host, { id: 'mac', label: 'Mac', remote: true });
  assert.equal(remappedLead.gitEvents.length, 1);
  assert.equal(remappedLead.gitEvents[0].sha, 'abcdef123456');
  assert.equal(remappedLead.gitEvents[0].label, 'Mac commit');

  const child = merged.sessions.find(s => s.sessionId === 'mac-child');
  assert.equal(child.parentSessionId, 'peer:mac:shared-id');
  assert.equal(child.rootSessionId, 'peer:mac:shared-id');
  assert.equal(child.supersedes, 'peer:mac:shared-id');

  assert.equal(merged.collisions.length, 1);
  assert.deepEqual(merged.collisions[0].agents, ['peer:mac:shared-id', 'mac-child']);
  assert.equal(merged.collisions[0].observations[0].agentId, 'peer:mac:shared-id');

  // Route map translates namespaced ID back to remote sessionId.
  const route = peerSync.routeForSession('peer:mac:shared-id');
  assert.equal(route.peerId, 'mac');
  assert.equal(route.remoteSessionId, 'shared-id');

  // Teams merged cleanly with host provenance.
  const teams = peerSync.mergeTeams([{ teamName: 'local-crew', members: [] }]);
  assert.equal(teams.length, 2);
  assert.deepEqual(teams[1].host, { id: 'mac', label: 'Mac', remote: true });

  // AgentManager -> Agent propagation.
  const world = new World();
  const manager = new AgentManager(world, { getSessions: async () => [], getTeams: async () => [] });
  t.after(() => manager.stop());
  const reCompacted = compactGitEventsForWire(merged.sessions);
  const rehydrated = rehydrateGitEvents(
    reCompacted.sessions.find(s => s.sessionId === 'peer:mac:shared-id').gitEvents,
    gitEventWireFrom(reCompacted),
  );
  assert.equal(rehydrated.length, 1);
  assert.equal(rehydrated[0].sha, 'abcdef123456');

  manager.handleWebSocketMessage({
    sessions: reCompacted.sessions,
    gitEventFields: reCompacted.gitEventFields,
    gitEventStringTables: reCompacted.gitEventStringTables,
    gitEventsById: reCompacted.gitEventsById,
    collisions: merged.collisions,
    teams,
  });
  const localAgent = world.agents.get('shared-id');
  const remoteAgent = world.agents.get('peer:mac:shared-id');
  assert.ok(localAgent instanceof Agent);
  assert.ok(remoteAgent instanceof Agent);
  assert.equal(localAgent.isRemote, false);
  assert.equal(localAgent.host, null);
  assert.equal(remoteAgent.isRemote, true);
  assert.deepEqual(remoteAgent.host, { id: 'mac', label: 'Mac', remote: true });
  assert.equal(remoteAgent.gitEvents.length, 1);
  assert.equal(remoteAgent.gitEvents[0].sha, 'abcdef123456');
});

test('staleness lifecycle marks remote rows stale at staleAfterMs, clears at clearAfterMs, and recovers cleanly', async (t) => {
  let now = 100_000;
  let online = true;
  const mockServer = http.createServer((req, res) => {
    if (!online) {
      res.writeHead(503);
      res.end();
      return;
    }
    if (req.url === '/api/sessions') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        sessions: [{ sessionId: 'mac-live', provider: 'claude', project: '/Users/dev/p', lastActivity: now }],
      }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ teams: [] }));
  });
  await new Promise(resolve => mockServer.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => mockServer.close(() => resolve())));
  const port = mockServer.address().port;

  const events = [];
  const peerSync = createPeerSync({
    peers: [{ id: 'mac', label: 'Mac', url: `http://127.0.0.1:${port}` }],
    clock: () => now,
    timings: {
      staleAfterMs: 15_000,
      clearAfterMs: 45_000,
      activePollIntervalMs: 60_000,
      idlePollIntervalMs: 60_000,
      backoffStepsMs: [60_000],
    },
    onChange: (ev) => events.push(ev),
    log: () => {},
    warn: () => {},
  });
  t.after(() => peerSync.stop());

  assert.equal(await peerSync._test.pollNow('mac'), true);
  assert.equal(peerSync.mergeWithLocal([], []).sessions.length, 1);
  assert.equal(peerSync.getDiagnostics()[0].state, 'connected');

  // Peer goes unreachable; within 15 s cached row stays fresh (no flicker).
  online = false;
  now += 5_000;
  assert.equal(await peerSync._test.pollNow('mac'), false);
  const grace = peerSync.mergeWithLocal([], []).sessions;
  assert.equal(grace.length, 1);
  assert.notEqual(grace[0].signalStale, true);

  // At 15 s, row is marked stale.
  now += 10_000;
  peerSync._test.evaluateStaleness('mac');
  const stale = peerSync.mergeWithLocal([], []).sessions;
  assert.equal(stale.length, 1);
  assert.equal(stale[0].signalStale, true);
  assert.equal(stale[0].freshness.state, 'stale');
  assert.equal(peerSync.getDiagnostics()[0].state, 'stale');
  assert.equal(events.at(-1).reason, 'peer-stale');

  // At 45 s, roster clears so browser gate departure can run.
  now += 30_000;
  peerSync._test.evaluateStaleness('mac');
  assert.equal(peerSync.mergeWithLocal([], []).sessions.length, 0);
  assert.equal(peerSync.getDiagnostics()[0].state, 'unreachable');
  assert.equal(events.at(-1).reason, 'peer-cleared');

  // Recovery brings the session back fresh.
  online = true;
  now += 5_000;
  assert.equal(await peerSync._test.pollNow('mac'), true);
  const recovered = peerSync.mergeWithLocal([], []).sessions;
  assert.equal(recovered.length, 1);
  assert.notEqual(recovered[0].signalStale, true);
  assert.equal(peerSync.getDiagnostics()[0].state, 'connected');
});

test('peer updates broadcast via watchManager without triggering local adapter disk scans', async (t) => {
  const adapters = require('../../claudeville/adapters');
  const origGetAll = adapters.getAllSessions;
  const origInvalidate = adapters.invalidateSessionCaches;
  let diskScans = 0;
  let invalidations = 0;
  let peerSessions = [];
  const fakePeerSync = {
    hasPeers: () => true,
    setActive: () => {},
    mergeWithLocal: (local, localCollisions) => ({
      sessions: local.concat(peerSessions),
      collisions: localCollisions,
    }),
    mergeTeams: (localTeams) => localTeams,
  };
  const broadcasts = [];
  const observedSpend = [];

  // Create a fresh watchManager bound to stubbed adapter counts.
  const watchPath = require.resolve('../../claudeville/server/watchManager.js');
  const prevWatchModule = require.cache[watchPath];
  adapters.getAllSessions = (_threshold, { overlayOnly } = {}) => {
    if (!overlayOnly) diskScans++;
    return [{ sessionId: 'local-1', provider: 'claude', project: '/home/dev/local', lastActivity: Date.now() }];
  };
  adapters.invalidateSessionCaches = (...args) => {
    invalidations++;
    return origInvalidate(...args);
  };
  delete require.cache[watchPath];
  const { createWatchManager: createFreshWatchManager } = require('../../claudeville/server/watchManager.js');
  t.after(() => {
    adapters.getAllSessions = origGetAll;
    adapters.invalidateSessionCaches = origInvalidate;
    if (prevWatchModule) require.cache[watchPath] = prevWatchModule;
  });

  let clients = 1;
  const watch = createFreshWatchManager({
    SERVER_IDENTITY: { version: 'test', bootId: '0123456789abcdef' },
    claudeAdapter: { getTeams: () => [] },
    getClientCount: () => clients,
    isShuttingDown: () => false,
    wsBroadcast: (message) => { broadcasts.push(message); return true; },
    wsSend: () => true,
    serverPerf: { dirtyMarks: 0, dirtyMarksCoalesced: 0, lastDirty: null, lastBroadcastStateBytes: 0 },
    recordBroadcast: () => {},
    recordWatchFailureDetail: () => {},
    sampleLinuxWatcherCount: () => {},
    onSessionsCollected: (sessions) => observedSpend.push(sessions.map(s => s.sessionId)),
    peerSync: fakePeerSync,
  });
  t.after(() => {
    watch.stopWatchTimers();
    watch.clearWatchers();
  });

  // Initial baseline scan (1 local disk scan).
  watch.broadcastUpdate({ force: true, reason: 'initial' });
  assert.equal(diskScans, 1);
  assert.equal(invalidations, 0);
  assert.equal(broadcasts.at(-1).sessions.length, 1);

  // Peer delivers a new session: must broadcast + update spend with ZERO local disk scans or invalidations.
  peerSessions = [{
    sessionId: 'remote-mac-1',
    provider: 'claude',
    project: '/Users/dev/mac',
    host: { id: 'mac', label: 'Mac', remote: true },
    lastActivity: Date.now(),
  }];
  watch.markProviderDataDirty({ kind: 'peer', reason: 'peer-ws' }, null, { coalesce: false });
  await waitFor(() => broadcasts.length >= 2, 1_500);

  assert.equal(diskScans, 1, 'peer update must not run a local disk scan');
  assert.equal(invalidations, 0, 'peer update must not invalidate local adapter caches');
  assert.deepEqual(broadcasts.at(-1).sessions.map(s => s.sessionId), ['local-1', 'remote-mac-1']);
  assert.deepEqual(observedSpend.at(-1), ['local-1', 'remote-mac-1']);
});

test('SpendJournal skips local transcript lookup for remote sessions', async (t) => {
  const tmpDir = makeTempDir('cv-peer-spend-');
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  let watchPathCalls = 0;
  const journal = createSpendJournal({
    dir: tmpDir,
    adapters: [{
      provider: 'claude',
      getWatchPaths: () => {
        watchPathCalls++;
        return [];
      },
    }],
  });
  await journal.start();
  t.after(() => journal.stop());

  const t0 = new Date(2026, 11, 30, 12).getTime();
  t.mock.method(Date, 'now', () => t0 + 2_000);
  // First collection establishes baseline.
  journal.observe([], t0);
  // New remote session arrives shortly after with usage.
  journal.observe([{
    sessionId: 'remote-spend-1',
    provider: 'claude',
    model: 'claude-sonnet-4-5',
    project: '/Users/dev/mac-proj',
    startedAt: t0 + 1_000,
    host: { id: 'mac', label: 'Mac', remote: true },
    tokenUsage: { input: 500, output: 200, cacheRead: 0, cacheCreate: 0, turnCount: 1 },
    cost: { usd: 0.05, availability: 'observed', source: 'estimate' },
  }], t0 + 2_000);
  await new Promise(resolve => setImmediate(resolve));

  assert.equal(watchPathCalls, 0, 'remote sessions must never ask local adapters for transcript paths');
  const today = journal.read();
  assert.equal(today.day.tokens, 700, 'remote session spend should be recorded in the daily ledger');
});

test('peerSync rejects self-loop responses matching localBootId', async (t) => {
  const mockServer = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      server: { version: 'test', bootId: 'same-boot-id-1234' },
      sessions: [{ sessionId: 'looped', provider: 'claude', project: '/home/dev/x', lastActivity: Date.now() }],
    }));
  });
  await new Promise(resolve => mockServer.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => mockServer.close(() => resolve())));
  const port = mockServer.address().port;

  const peerSync = createPeerSync({
    peers: [{ id: 'self', label: 'Self', url: `http://127.0.0.1:${port}` }],
    localBootId: 'same-boot-id-1234',
    log: () => {},
    warn: () => {},
  });
  t.after(() => peerSync.stop());

  assert.equal(await peerSync._test.pollNow('self'), false);
  assert.equal(peerSync.mergeWithLocal([], []).sessions.length, 0);
  assert.equal(peerSync.getDiagnostics()[0].errorCode, 'SELF_LOOP');
});

test('end-to-end tunneled peer sync across two isolated ClaudeVille servers (WS push, Host header, detail proxy, /api/perf)', async (t) => {
  const macHome = makeTempDir('cv-mac-peer-');
  const pcHome = makeTempDir('cv-pc-primary-');
  t.after(() => {
    fs.rmSync(macHome, { recursive: true, force: true });
    fs.rmSync(pcHome, { recursive: true, force: true });
  });

  const macFixture = createClaudeFixture(macHome, {
    sessionId: 'mac-session-001',
    projectName: 'mac-repo',
    message: 'Hello from Mac Claude',
    toolName: 'Bash',
  });
  const pcFixture = createClaudeFixture(pcHome, {
    sessionId: 'pc-session-001',
    projectName: 'pc-repo',
    message: 'Hello from PC Claude',
    toolName: 'Read',
  });

  // 1. Start the "Mac" isolated ClaudeVille server.
  const macServer = await startIsolatedServer({ home: macHome });
  t.after(() => macServer.stop());

  // 2. Start a local TCP forwarder on a different port simulating `ssh -N -L localPort:127.0.0.1:macPort`.
  //    Without `Host: 127.0.0.1:<macPort>`, the Mac server rejects requests with HTTP 421.
  const tunnel = await startTcpForwarder(macServer.port);
  t.after(() => tunnel.close());

  // 3. Configure the "PC" isolated server to peer with Mac via the tunnel port + remotePort override.
  const pcPeersFile = path.join(pcHome, '.claudeville', 'peers.json');
  fs.mkdirSync(path.dirname(pcPeersFile), { recursive: true });
  fs.writeFileSync(pcPeersFile, JSON.stringify({
    peers: [{
      id: 'mac',
      label: 'Mac',
      url: `http://127.0.0.1:${tunnel.port}`,
      remotePort: macServer.port,
    }],
  }));

  const pcServer = await startIsolatedServer({ home: pcHome });
  t.after(() => pcServer.stop());

  // Wait for PC's initial peer pull to import Mac's session.
  const initialSessions = await waitFor(async () => {
    const res = await requestJson(pcServer.port, '/api/sessions');
    return res.data.sessions.some(s => s.sessionId === 'mac-session-001') ? res.data : null;
  }, 6_000);

  const pcRow = initialSessions.sessions.find(s => s.sessionId === 'pc-session-001');
  const macRow = initialSessions.sessions.find(s => s.sessionId === 'mac-session-001');
  assert.ok(pcRow, 'PC local session must be present');
  assert.ok(macRow, 'Mac remote session must be present');
  assert.equal(pcRow.host, undefined, 'local session must omit host');
  assert.deepEqual(macRow.host, { id: 'mac', label: 'Mac', remote: true });

  // Connect a browser WebSocket client to PC; PC switches peerSync into active WS mode.
  const wsClient = new WsTestClient(pcServer.port, 5_000);
  t.after(() => wsClient.close());
  assert.equal(await wsClient.connect(), 101);
  const initFrame = await wsClient.waitForMessage(m => m?.type === 'init');
  assert.ok(initFrame.sessions.some(s => s.sessionId === 'mac-session-001' && s.host?.remote === true));

  // Verify `/api/perf` reports safe peer telemetry and transitions to WS transport.
  const perfPayload = await waitFor(async () => {
    const res = await requestJson(pcServer.port, '/api/perf');
    const macPeer = res.data.peers?.find(p => p.id === 'mac');
    return macPeer?.state === 'connected' && macPeer.transport === 'ws' ? macPeer : null;
  }, 6_000);
  assert.equal(perfPayload.label, 'Mac');
  assert.equal(perfPayload.sessions, 1);
  assert.equal(perfPayload.errorCode, null);
  assert.equal(Object.hasOwn(perfPayload, 'url'), false, '/api/perf must not leak peer URLs');

  // Verify GET /api/session-detail proxies the remote Mac session transparently.
  const singleDetail = await requestJson(
    pcServer.port,
    `/api/session-detail?provider=claude&sessionId=mac-session-001&project=${encodeURIComponent(macFixture.project)}`,
  );
  assert.equal(singleDetail.statusCode, 200);
  assert.equal(singleDetail.data.sessionId, 'mac-session-001');
  assert.deepEqual(singleDetail.data.host, { id: 'mac', label: 'Mac', remote: true });
  assert.ok(Array.isArray(singleDetail.data.toolHistory) && singleDetail.data.toolHistory.length >= 1);

  // Verify POST /api/session-details splits mixed local + remote items and reassembles under caller keys.
  const batchDetail = await requestJson(pcServer.port, '/api/session-details', {
    method: 'POST',
    body: {
      items: [
        { key: 'k-local', provider: 'claude', sessionId: 'pc-session-001', project: pcFixture.project },
        { key: 'k-mac', provider: 'claude', sessionId: 'mac-session-001', project: macFixture.project },
      ],
    },
  });
  assert.equal(batchDetail.statusCode, 200);
  assert.equal(batchDetail.data.count, 2);
  assert.equal(batchDetail.data.details['k-local'].sessionId, 'pc-session-001');
  assert.equal(batchDetail.data.details['k-local'].host, undefined);
  assert.equal(batchDetail.data.details['k-mac'].sessionId, 'mac-session-001');
  assert.deepEqual(batchDetail.data.details['k-mac'].host, { id: 'mac', label: 'Mac', remote: true });
  assert.ok(batchDetail.data.details['k-mac'].toolHistory.some(t => t.tool === 'Bash'));
});

test('ActivityPanel shows remote host metadata, labels remote resume command, and hides local Hobotnica focus', (t) => {
  const body = new MiniElement('body');
  const idOf = (el, id) => { el.id = id; return el; };

  const panelEl = idOf(new MiniElement('aside'), 'activityPanel');
  const header = new MiniElement('div');
  header.className = 'activity-panel__header';
  const agentInfo = new MiniElement('div');
  agentInfo.className = 'activity-panel__agent-info';
  const actions = new MiniElement('span');
  actions.appendChild(idOf(new MiniElement('button'), 'panelClose'));
  const statusLine = new MiniElement('div');
  statusLine.appendChild(idOf(new MiniElement('span'), 'panelAgentStatus'));
  agentInfo.append(
    idOf(new MiniElement('span'), 'panelAgentName'),
    actions,
    statusLine,
    idOf(new MiniElement('div'), 'panelProvenance'),
  );
  header.appendChild(agentInfo);

  const meta = new MiniElement('div');
  meta.className = 'activity-panel__meta';
  for (const [rowId, valId] of [
    ['panelLevelRow', 'panelLevel'],
    ['panelTeamRow', 'panelTeam'],
    ['panelMoodRow', 'panelMood'],
    ['panelLastActiveRow', 'panelLastActive'],
    ['panelModeRow', 'panelMode'],
  ]) {
    const row = idOf(new MiniElement('div'), rowId);
    row.appendChild(idOf(new MiniElement('span'), valId));
    meta.appendChild(row);
  }

  const costSec = new MiniElement('div');
  costSec.className = 'activity-panel__section';
  costSec.dataset.section = 'cost-tokens';
  const tokenUsage = idOf(new MiniElement('div'), 'panelTokenUsage');
  const barWrap = new MiniElement('div');
  barWrap.className = 'activity-panel__context-bar-wrap';
  barWrap.appendChild(idOf(new MiniElement('div'), 'panelContextBar'));
  const tokenGrid = idOf(new MiniElement('div'), 'panelTokenGrid');
  for (const id of ['panelInputTokens', 'panelOutputTokens', 'panelCacheRead', 'panelCacheCreate', 'panelCacheHit', 'panelTurnCount']) {
    tokenGrid.appendChild(idOf(new MiniElement('span'), id));
  }
  const statWrap = new MiniElement('div');
  statWrap.append(idOf(new MiniElement('span'), 'panelContextNumeral'), idOf(new MiniElement('span'), 'panelContextSize'));
  const costRow = idOf(new MiniElement('div'), 'panelCostRow');
  costRow.append(idOf(new MiniElement('span'), 'panelEstCost'), idOf(new MiniElement('span'), 'panelCostLabel'));
  tokenUsage.append(statWrap, costRow, barWrap, tokenGrid, idOf(new MiniElement('div'), 'panelNoUsage'));
  costSec.appendChild(tokenUsage);

  const curSec = new MiniElement('div');
  curSec.className = 'activity-panel__section';
  curSec.dataset.section = 'current-tool';
  const curTool = idOf(new MiniElement('div'), 'panelCurrentTool');
  for (const cls of ['activity-panel__tool-icon', 'activity-panel__tool-name', 'activity-panel__tool-input']) {
    const span = new MiniElement('span');
    span.className = cls;
    curTool.appendChild(span);
  }
  curSec.appendChild(curTool);
  const histSec = new MiniElement('div');
  histSec.className = 'activity-panel__section';
  histSec.dataset.section = 'tool-history';
  histSec.appendChild(idOf(new MiniElement('div'), 'panelToolHistory'));
  const msgSec = new MiniElement('div');
  msgSec.className = 'activity-panel__section';
  msgSec.dataset.section = 'messages';
  msgSec.appendChild(idOf(new MiniElement('div'), 'panelMessages'));

  panelEl.append(header, meta, costSec, curSec, histSec, msgSec);
  body.appendChild(panelEl);

  const findById = (root, targetId) => {
    if (!root || root.nodeType !== 1) return null;
    if (root.id === targetId) return root;
    for (const child of root.children || []) {
      const hit = findById(child, targetId);
      if (hit) return hit;
    }
    return null;
  };
  const doc = Object.assign(new EventTarget(), {
    body,
    activeElement: null,
    hidden: true,
    getElementById: (id) => findById(body, id),
    createElement: (tag) => {
      const node = new MiniElement(tag);
      if (tag === 'canvas') {
        const { ctx } = raster(64, 64, { record: true });
        node.getContext = () => ctx;
      }
      return node;
    },
    createElementNS: (_ns, tag) => new MiniElement(tag),
    createTextNode: (textContent) => ({ nodeType: 3, textContent, remove() {} }),
    querySelectorAll: () => [],
  });

  let panel;
  installFolioGlobals(t, {
    Node: MiniElement,
    Image: class {},
    window: new EventTarget(),
    document: doc,
  }, () => panel?.destroy());

  const focusedExternal = [];
  panel = new ActivityPanel({
    onFocusExternal: (agent) => focusedExternal.push(agent.id),
  });

  const remoteAgent = new Agent({
    id: 'mac-panel-1',
    name: 'Mac Oak',
    model: 'claude-opus-5-6',
    provider: 'claude',
    status: 'working',
    projectPath: '/Users/dev/app',
    hobotnica: { threadId: 'th-remote-1' },
    host: { id: 'mac', label: 'Mac', remote: true },
  });
  panel.show(remoteAgent);
  assert.match(panel.dom.panelProvenance.textContent, /\bMac$/);
  assert.equal(panel._hostRowEl.style.display, '');
  assert.equal(panel._hostValueEl.textContent, 'Mac');
  assert.equal(panel._openHobotnicaBtn.style.display, 'none', 'local Hobotnica focus button must hide for remote agents');

  panel._setClosedTurnDetail({ resumeCommand: "cd '/Users/dev/app' && claude --resume mac-panel-1" });
  assert.equal(panel._resumeRowEl.style.display, '');
  assert.equal(panel._resumeLabelEl.textContent, 'Resume (Mac)');
  assert.match(panel._resumeCopyBtn.title, /run on Mac/i);

  panel._onOpenHobotnicaClick();
  assert.deepEqual(focusedExternal, [], 'remote agent click must never dispatch focus-external');

  const localAgent = new Agent({
    id: 'pc-panel-1',
    name: 'PC Birch',
    model: 'claude-opus-5-6',
    provider: 'claude',
    status: 'working',
    projectPath: '/home/dev/app',
    hobotnica: { threadId: 'th-local-1' },
  });
  panel.show(localAgent);
  assert.doesNotMatch(panel.dom.panelProvenance.textContent, /\bMac$/);
  assert.equal(panel._hostRowEl.style.display, 'none');
  assert.equal(panel._openHobotnicaBtn.style.display, '');
  panel._setClosedTurnDetail({ resumeCommand: "cd '/home/dev/app' && claude --resume pc-panel-1" });
  assert.equal(panel._resumeLabelEl.textContent, 'Resume');
});
