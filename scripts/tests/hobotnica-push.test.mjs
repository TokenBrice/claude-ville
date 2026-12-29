// Stage 4 — Deep Hobotnica Integration tests:
// - hobotnicaPush.js helper-plus-fold: canonical-ID overlay without duplicates,
//   pre-native hold, provider_native ignore, diskless GLM (`zai-hbt-*`) + detail routing,
//   cross-provider wave parentSessionId/rootSessionId with `teamName: null`,
//   `supersedes` handoff, instance isolation + bootId reset, chunked snapshots,
//   30s stale / 60s drop TTL + SessionResidency non-retention, waitAudience Bell Lane gating,
//   focus canonical ID resolution, and AntigravityAdapter Hobotnica ACP discovery isolation.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import test from 'node:test';
import { makeTempDir } from './support/tmp.mjs';
import { resolveAgentStatus, normalizeSignalSource } from '../../claudeville/src/domain/services/StatusResolver.js';
import { AgentStatus } from '../../claudeville/src/domain/value-objects/AgentStatus.js';
import { World } from '../../claudeville/src/domain/entities/World.js';
import { AgentManager } from '../../claudeville/src/application/AgentManager.js';
import { eventBus } from '../../claudeville/src/domain/events/DomainEvent.js';
import { AgentEventStream } from '../../claudeville/src/presentation/character-mode/AgentEventStream.js';
import { CueGovernor } from '../../claudeville/src/presentation/shared/audio/CueGovernor.js';
import { SignalDirector } from '../../claudeville/src/presentation/shared/audio/SignalDirector.js';

const require = createRequire(import.meta.url);
const {
  HobotnicaPushStore,
  hobotnicaPush,
  PUSH_STALE_TTL_MS,
  PUSH_DROP_TTL_MS,
  normalizeProvider,
} = require('../../claudeville/adapters/hobotnicaPush.js');
const {
  normalizeSession,
  getSessionDetailByProvider,
} = require('../../claudeville/adapters/index.js');
const { AntigravityAdapter } = require('../../claudeville/adapters/antigravity.js');
const { SessionResidency } = require('../../claudeville/services/sessionResidency.js');
const t3code = require('../../claudeville/adapters/t3code.js');

let nodeSqlite = null;
try {
  nodeSqlite = require('node:sqlite');
} catch {
  // node:sqlite unavailable
}

function makeAgent(overrides = {}) {
  const now = overrides.updatedAtMs || 1_750_000_000_000;
  return {
    key: 'agent-1',
    subagentId: 'sub-1',
    owningThreadId: 'th-1',
    parentThreadId: null,
    childThreadId: null,
    origin: 'root',
    waveId: null,
    supersedes: null,
    role: 'engineer',
    title: 'Main Agent',
    providerDriver: 'claudeAgent',
    providerInstanceId: 'claude',
    model: 'claude-sonnet-4-6',
    nativeSessionId: null,
    cwd: '/work/repo',
    projectName: 'repo',
    turnState: 'working',
    phase: 'thinking',
    activeToolName: null,
    currentActivityLabel: 'Thinking',
    latestSnippet: 'Planning changes',
    workingSet: [],
    planProgress: null,
    tokenUsage: null,
    pendingActions: [],
    waitAudience: null,
    startedAtMs: now - 5_000,
    updatedAtMs: now,
    completedAtMs: null,
    ...overrides,
  };
}

function makeSnapshot(agents, overrides = {}) {
  const now = overrides.serverTimeMs || 1_750_000_000_000;
  return {
    protocol: 'hobotnica-telemetry.v1',
    type: 'snapshot',
    instanceId: 'inst-dev',
    bootId: 'boot-1',
    seq: 1,
    mode: 'dev',
    snapshotId: 'snap-1',
    chunkIndex: 0,
    totalChunks: 1,
    serverTimeMs: now,
    agents,
    ...overrides,
  };
}

test('empty live instances skip disk indexing and retire former focus aliases', () => {
  const store = new HobotnicaPushStore({ now: () => 1_750_000_000_000 });
  const disk = [{ provider: 'claude', sessionId: 'disk' }];
  store.ingest(makeSnapshot([makeAgent({ nativeSessionId: 'disk' })]));
  store.fold(disk);
  assert.equal(store.resolveCanonicalId({ threadId: 'th-1' }), 'disk');
  store.ingest(makeSnapshot([], { seq: 2, snapshotId: 'snap-2' }));
  store.ingest(makeSnapshot([], { instanceId: 'second' }));
  store._buildDiskIndex = () => assert.fail('no disk index needed');
  assert.equal(store.fold(disk), disk);
  assert.equal(store.resolveCanonicalId({ threadId: 'th-1' }), 'th-1');
});

test('normalizeProvider maps Hobotnica drivers and GLM aliases accurately', () => {
  assert.equal(normalizeProvider({ providerDriver: 'claudeAgent' }), 'claude');
  assert.equal(normalizeProvider({ providerDriver: 'claude-agent' }), 'claude');
  assert.equal(normalizeProvider({ providerDriver: 'claude_agent' }), 'claude');
  assert.equal(normalizeProvider({ providerDriver: 'codex' }), 'codex');
  assert.equal(normalizeProvider({ providerDriver: 'antigravity' }), 'antigravity');
  assert.equal(normalizeProvider({ providerDriver: 'acp-registry', model: 'glm-5.4' }), 'zai');
  assert.equal(normalizeProvider({ providerDriver: 'acp', providerInstanceId: 'glm-agent' }), 'zai');
  assert.equal(normalizeProvider({ provider: 'glm' }), 'zai');
  assert.equal(normalizeProvider({ provider: 'zai' }), 'zai');
});

test('telemetry v1 enriches disk-backed and push-only agents while preserving old activity fallbacks', () => {
  const now = 1_750_000_000_000;
  const store = new HobotnicaPushStore({ now: () => now });
  const disk = [
    { sessionId: 'legacy-claude', provider: 'claude', lastActivity: now - 500 },
    { sessionId: 'enriched-claude', provider: 'claude', lastActivity: now - 500 },
    { sessionId: 'zai-disk', provider: 'zai', lastActivity: now - 500 },
  ];
  const teamName = `Crew${'x'.repeat(60)}`;
  const enriched = {
    teamName: `  Cr\u0000e\u202ew\u007f\u009f\u2066${'x'.repeat(100)}  `,
    lastTurnActivityAtMs: now - 30_000,
    updatedAtMs: now,
    mood: 'reviewing',
  };
  store.ingest(makeSnapshot([
    makeAgent({ key: 'legacy', nativeSessionId: 'legacy-claude', updatedAtMs: now - 1_000 }),
    makeAgent({ ...enriched, key: 'claude', nativeSessionId: 'enriched-claude' }),
    makeAgent({ ...enriched, key: 'disk-zai', owningThreadId: 'disk-thread', provider: 'zai', nativeSessionId: 'disk' }),
    makeAgent({ ...enriched, key: 'push-zai', provider: 'zai' }),
  ]));
  const sessions = store.fold(disk, now, { normalizeSession });
  const legacy = sessions.find(session => session.sessionId === 'legacy-claude');
  assert.equal(legacy.teamName, null);
  assert.equal(legacy.mood, null);
  assert.equal(legacy.lastActivity, now - 500);
  assert.equal(legacy.signalObservedAt, now - 1_000);
  for (const id of ['enriched-claude', 'zai-disk', 'zai-hbt-th-1']) {
    const session = sessions.find(candidate => candidate.sessionId === id);
    assert.equal(session?.teamName, teamName, id);
    assert.equal(session.mood, 'reviewing');
    assert.equal(session.lastActivity, enriched.lastTurnActivityAtMs);
    assert.equal(session.signalObservedAt, now);
  }
});

test('telemetry team changes reach join events and arrival cue timing, including cleared teams', t => {
  const now = 1_750_000_000_000;
  t.mock.method(Date, 'now', () => now);
  const store = new HobotnicaPushStore({ now: () => now });
  const world = new World();
  const manager = new AgentManager(world, null, { clock: () => now });
  const stream = new AgentEventStream(world);
  const governor = new CueGovernor({ aggregationWindowMs: 25, teamHoldMs: 100, minSpacingMs: 0 });
  const arrivals = [];
  const signals = new SignalDirector({
    world,
    cues: {
      governor,
      kit: {
        play: (kind, cue) => kind === 'arrival' && governor.submit(
          { ...cue, kind, cooldownMs: 0 },
          ({ teamName }, { delayMs }) => { arrivals.push([teamName, delayMs]); },
        ),
      },
    },
  });
  const joined = [];
  const off = eventBus.on('team:joined', ({ teamName }) => joined.push(teamName));
  t.after(() => {
    off();
    signals.destroy();
    governor.destroy();
    stream.dispose();
    manager.stop();
  });
  const raw = makeAgent({ provider: 'zai' });
  const id = 'zai-hbt-th-1';
  const publish = () => {
    const [session] = store.fold([], now, { normalizeSession });
    manager.handleWebSocketMessage({ sessions: [session] });
    return session;
  };
  const arrive = () => {
    governor.clearRoutine();
    eventBus.emit('village:scene', { kind: 'arrival', agentId: id });
  };
  const update = (seq, fields) => {
    store.ingest({
      ...makeSnapshot([], { seq }),
      type: 'delta',
      upserts: [{ ...raw, ...fields }],
    });
    return publish();
  };

  store.ingest(makeSnapshot([raw]));
  const legacy = publish();
  assert.equal(legacy.lastActivity, now);
  assert.equal(legacy.teamName, null);
  assert.equal(legacy.mood, null);
  arrive();

  update(2, { teamName: ' Crew\u202e ', mood: 'working', lastTurnActivityAtMs: now - 500 });
  assert.equal(world.agents.get(id).teamName, 'Crew');
  assert.equal(world.agents.get(id).lastSessionActivity, now - 500);
  arrive();
  update(3, { teamName: 'Other crew' });
  update(4, { teamName: 'Other crew' });
  const cleared = update(5, { teamName: ' \u0000\u200f ', mood: 'constructor', lastTurnActivityAtMs: String(now - 500) });
  assert.equal(cleared.teamName, null);
  assert.equal(cleared.mood, null);
  assert.equal(cleared.lastActivity, now);
  assert.equal(world.agents.get(id).teamName, null);
  arrive();

  assert.deepEqual(joined, ['Crew', 'Other crew']);
  assert.deepEqual(arrivals, [[null, 25], ['Crew', 100], [null, 25]]);
});

test('canonical-ID overlay matches Claude, Antigravity, Codex, and disk GLM without duplicates and preserves disk artifacts', () => {
  const now = 1_750_000_000_000;
  const store = new HobotnicaPushStore({ now: () => now });

  const diskSessions = [
    normalizeSession({
      sessionId: 'claude-uuid-1111',
      provider: 'claude',
      project: '/work/repo',
      model: 'claude-sonnet-4-6',
      lastActivity: now - 5000,
      turnState: 'working',
      gitEvents: [{ id: 'g1', type: 'commit', sha: 'abc1234', ts: now - 4000 }],
      dialogue: { text: 'Checking tests', full: 'Checking tests', kind: 'intent', source: 'tool', authorship: 'model', fidelity: 'verbatim', redacted: false, observedAt: now - 3000, actionId: 'a1' },
      lastResults: [{ id: 'r1', tool: 'Bash', detail: 'npm test', exitCode: 0, exitCodeSource: 'exit', completedAt: now - 2000, source: 'transcript' }],
      todos: [{ subject: 'Ship Stage 4', status: 'in_progress', phase: null }],
      compactions: [{ at: now - 10_000, trigger: 'auto', preTokens: 50000, postTokens: 12000, durationMs: 800 }],
      compactionCount: 1,
      workingSet: [{ path: 'src/existing.js', op: 'read', at: now - 6000, source: 'transcript' }],
    }),
    normalizeSession({
      sessionId: 'antigravity-conv-2222',
      provider: 'antigravity',
      project: '/work/repo',
      model: 'gemini-4-neon',
      lastActivity: now - 4000,
      turnState: 'working',
    }),
    normalizeSession({
      sessionId: 'codex-2026-11-27T12-00-00-thread-3333',
      provider: 'codex',
      agentId: 'thread-3333',
      project: '/work/repo',
      model: 'gpt-5.4',
      lastActivity: now - 3000,
      turnState: 'working',
    }),
    normalizeSession({
      sessionId: 'zai-glm-disk-4444',
      provider: 'zai',
      agentId: 'glm-disk-4444',
      project: '/work/repo',
      model: 'glm-5.4',
      lastActivity: now - 2000,
      turnState: 'working',
    }),
  ];

  store.ingest(makeSnapshot([
    makeAgent({
      key: 'k-claude',
      subagentId: 'sub-c',
      owningThreadId: 'th-claude',
      providerDriver: 'claudeAgent',
      nativeSessionId: 'claude-uuid-1111',
      waveId: 'wave-alpha',
      phase: 'tool_running',
      activeToolName: 'Edit',
      workingSet: [{ path: 'src/pushed.js', op: 'edit', at: now - 1000, source: 'push' }],
      updatedAtMs: now,
    }),
    makeAgent({
      key: 'k-agy',
      subagentId: 'sub-a',
      owningThreadId: 'th-agy',
      providerDriver: 'antigravity',
      nativeSessionId: 'conv-2222',
      updatedAtMs: now,
    }),
    makeAgent({
      key: 'k-codex',
      subagentId: 'sub-x',
      owningThreadId: 'th-codex',
      providerDriver: 'codex',
      nativeSessionId: 'thread-3333',
      rolloutPath: '/home/u/.codex/sessions/2026/11/27/rollout-2026-11-27T12-00-00-thread-3333.jsonl',
      updatedAtMs: now,
    }),
    makeAgent({
      key: 'k-glm-disk',
      subagentId: 'sub-g',
      owningThreadId: 'th-glm-disk',
      providerDriver: 'acp-registry',
      model: 'glm-5.4',
      nativeSessionId: 'glm-disk-4444',
      updatedAtMs: now,
    }),
  ], { serverTimeMs: now }), now);

  const folded = store.fold(diskSessions, now, { normalizeSession });
  assert.equal(folded.length, 4, 'must overlay without creating any duplicate villagers');

  const claude = folded.find(s => s.sessionId === 'claude-uuid-1111');
  assert.equal(claude.signalSource, 'push');
  assert.equal(claude.waveId, 'wave-alpha');
  assert.equal(claude.teamName, null);
  assert.equal(claude.gitEvents.length, 1, 'disk gitEvents preserved');
  assert.equal(claude.dialogue?.text, 'Checking tests', 'disk dialogue preserved');
  assert.equal(claude.lastResults.length, 1, 'disk lastResults preserved');
  assert.equal(claude.todos.length, 1, 'disk todos preserved');
  assert.equal(claude.compactionCount, 1, 'disk compactions preserved');
  assert.deepEqual(
    claude.workingSet.map(item => [item.path, item.op, item.source]),
    [['src/pushed.js', 'write', 'push'], ['src/existing.js', 'read', 'transcript']],
  );
  assert.deepEqual(claude.hobotnica, {
    instanceId: 'inst-dev',
    threadId: 'th-claude',
    childThreadId: null,
    subagentId: null,
    parentThreadId: null,
    waveId: 'wave-alpha',
    pushOnly: false,
  });

  assert.equal(folded.find(s => s.sessionId === 'antigravity-conv-2222')?.signalSource, 'push');
  assert.equal(folded.find(s => s.sessionId === 'codex-2026-11-27T12-00-00-thread-3333')?.signalSource, 'push');
  assert.equal(folded.find(s => s.sessionId === 'zai-glm-disk-4444')?.signalSource, 'push');
  assert.equal(folded.some(s => s.sessionId.startsWith('zai-hbt-')), false, 'disk GLM matched without synthesizing twin');
});

test('pre-native hold suppresses phantom disk-backed villagers and ignores provider_native entries', () => {
  const now = 1_750_000_000_000;
  const store = new HobotnicaPushStore({ now: () => now });
  store.ingest(makeSnapshot([
    makeAgent({ key: 'pre-claude', owningThreadId: 'th-c', providerDriver: 'claudeAgent', nativeSessionId: null }),
    makeAgent({ key: 'pre-codex', owningThreadId: 'th-x', providerDriver: 'codex', nativeSessionId: null }),
    makeAgent({ key: 'pre-agy', owningThreadId: 'th-a', providerDriver: 'antigravity', nativeSessionId: null }),
    makeAgent({ key: 'native-child', owningThreadId: 'th-n', origin: 'provider_native', providerDriver: 'zai', model: 'glm-5.4' }),
  ], { serverTimeMs: now }), now);

  const folded = store.fold([], now, { normalizeSession });
  assert.equal(folded.length, 0, 'pre-native disk providers and provider_native entries never spawn phantom villagers');
});

test('diskless GLM synthesizes zai-hbt-<threadId> with agent.zai.glm sprite and keeps detail off list broadcast', () => {
  const now = Date.now();
  hobotnicaPush.clear();
  try {
    hobotnicaPush.ingest(makeSnapshot([
      makeAgent({
        key: 'k-glm-1',
        subagentId: 'sub-glm-1',
        owningThreadId: 'th-root',
        parentThreadId: 'th-root',
        childThreadId: 'th-glm-child-1',
        origin: 'app_owned',
        waveId: 'wave-9',
        title: 'GLM Scout',
        providerDriver: 'acp-registry',
        providerInstanceId: 'glm-5.4',
        model: 'glm-5.4',
        nativeSessionId: null,
        cwd: '/work/hobotnica',
        phase: 'tool_running',
        activeToolName: 'read_file',
        tokenUsage: { inputTokens: 1200, outputTokens: 340, cachedInputTokens: 800 },
        workingSet: [{ path: 'apps/server/src/http.ts', op: 'search', at: now - 200, source: 'push' }],
        recentTools: [{ tool: 'read_file', detail: 'apps/server/src/http.ts', ts: now - 500 }],
        recentMessages: [{ role: 'assistant', content: 'Inspecting focus route.', ts: now - 100 }],
        updatedAtMs: now,
      }),
    ], { serverTimeMs: now }), now);

    const folded = hobotnicaPush.fold([], now, { normalizeSession });
    assert.equal(folded.length, 1);
    const glm = folded[0];
    assert.equal(glm.sessionId, 'zai-hbt-th-glm-child-1');
    assert.equal(glm.provider, 'zai');
    assert.equal(glm.model, 'glm-5.4');
    assert.equal(glm.spriteId, 'agent.zai.glm');
    assert.equal(glm.agentType, 'sub-agent');
    assert.equal(glm.subagentKind, 'delegate');
    assert.equal(glm.teamName, null);
    assert.equal(glm.signalSource, 'push');
    assert.equal(glm.tokenUsage.input, 1200);
    assert.equal(glm.tokenUsage.output, 340);
    assert.equal(glm.tokenUsage.cacheRead, 800);
    assert.equal(glm.recentTools, undefined, 'detail tools stay off list payload');
    assert.equal(glm.recentMessages, undefined, 'detail messages stay off list payload');
    assert.deepEqual(glm.hobotnica, {
      instanceId: 'inst-dev',
      threadId: 'th-root',
      childThreadId: 'th-glm-child-1',
      subagentId: 'sub-glm-1',
      parentThreadId: 'th-root',
      waveId: 'wave-9',
      pushOnly: true,
    });

    const detail = getSessionDetailByProvider('zai', 'zai-hbt-th-glm-child-1', '/work/hobotnica');
    assert.equal(detail.provider, 'zai');
    assert.equal(detail.sessionId, 'zai-hbt-th-glm-child-1');
    assert.equal(detail.toolHistory.length, 1);
    assert.equal(detail.toolHistory[0].tool, 'read_file');
    assert.equal(detail.messages.length, 1);
    assert.equal(detail.messages[0].content, 'Inspecting focus route.');
    assert.equal(detail.freshness.state, 'fresh');
  } finally {
    hobotnicaPush.clear();
  }
});

test('cross-provider wave resolves parentSessionId, rootSessionId, teamName: null, and focus canonical IDs', () => {
  const now = 1_750_000_000_000;
  const store = new HobotnicaPushStore({ now: () => now });

  const diskSessions = [
    normalizeSession({ sessionId: 'antigravity-root-conv', provider: 'antigravity', lastActivity: now - 1000 }),
    normalizeSession({ sessionId: 'claude-del-uuid', provider: 'claude', lastActivity: now - 800 }),
    normalizeSession({ sessionId: 'codex-2026-11-27T12-00-00-del-codex', provider: 'codex', agentId: 'del-codex', lastActivity: now - 700 }),
  ];

  store.ingest(makeSnapshot([
    makeAgent({
      key: 'k-root',
      subagentId: 'sub-root',
      owningThreadId: 'th-root',
      origin: 'root',
      waveId: 'wave-42',
      providerDriver: 'antigravity',
      nativeSessionId: 'root-conv',
      updatedAtMs: now,
    }),
    makeAgent({
      key: 'k-claude',
      subagentId: 'sub-claude',
      owningThreadId: 'th-root',
      parentThreadId: 'th-root',
      childThreadId: 'th-del-claude',
      origin: 'app_owned',
      waveId: 'wave-42',
      providerDriver: 'claudeAgent',
      nativeSessionId: 'claude-del-uuid',
      updatedAtMs: now,
    }),
    makeAgent({
      key: 'k-codex',
      subagentId: 'sub-codex',
      owningThreadId: 'th-root',
      parentThreadId: 'th-root',
      childThreadId: 'th-del-codex',
      origin: 'app_owned',
      waveId: 'wave-42',
      providerDriver: 'codex',
      nativeSessionId: 'del-codex',
      updatedAtMs: now,
    }),
    makeAgent({
      key: 'k-glm-grandchild',
      subagentId: 'sub-glm-gc',
      owningThreadId: 'th-root',
      parentThreadId: 'th-del-claude',
      childThreadId: 'th-del-glm-gc',
      origin: 'app_owned',
      waveId: 'wave-42',
      providerDriver: 'acp-registry',
      model: 'glm-5.4',
      nativeSessionId: null,
      updatedAtMs: now,
    }),
  ], { serverTimeMs: now }), now);

  const folded = store.fold(diskSessions, now, { normalizeSession });
  const claude = folded.find(s => s.sessionId === 'claude-del-uuid');
  const codex = folded.find(s => s.sessionId === 'codex-2026-11-27T12-00-00-del-codex');
  const glmGrandchild = folded.find(s => s.sessionId === 'zai-hbt-th-del-glm-gc');

  assert.equal(claude.parentSessionId, 'antigravity-root-conv');
  assert.equal(claude.rootSessionId, 'antigravity-root-conv');
  assert.equal(claude.teamName, null);
  assert.equal(claude.waveId, 'wave-42');
  assert.equal(claude.agentType, 'sub-agent');
  assert.equal(claude.subagentKind, 'delegate');

  assert.equal(codex.parentSessionId, 'antigravity-root-conv');
  assert.equal(codex.rootSessionId, 'antigravity-root-conv');
  assert.equal(codex.teamName, null);

  assert.equal(glmGrandchild.parentSessionId, 'claude-del-uuid');
  assert.equal(glmGrandchild.rootSessionId, 'antigravity-root-conv');
  assert.equal(glmGrandchild.teamName, null);

  // Focus canonical ID resolution
  assert.equal(store.resolveCanonicalId({ threadId: 'th-root', subagentId: 'sub-codex' }), 'codex-2026-11-27T12-00-00-del-codex');
  assert.equal(store.resolveCanonicalId({ threadId: 'th-del-glm-gc' }), 'zai-hbt-th-del-glm-gc');
  assert.equal(store.resolveCanonicalId({ nativeSessionId: 'root-conv', provider: 'antigravity' }), 'antigravity-root-conv');
});

test('supersedes stamps sessionEndedAt on old session, sets successor supersedes, and emits agent:superseded once', () => {
  const now = 1_750_000_000_000;
  const store = new HobotnicaPushStore({ now: () => now });
  store.ingest(makeSnapshot([
    makeAgent({
      key: 'old-glm',
      subagentId: 'sub-old',
      owningThreadId: 'th-old',
      providerDriver: 'zai',
      model: 'glm-5.4',
      updatedAtMs: now - 1000,
    }),
    makeAgent({
      key: 'new-glm',
      subagentId: 'sub-new',
      owningThreadId: 'th-new',
      supersedes: 'old-glm',
      providerDriver: 'zai',
      model: 'glm-5.4',
      updatedAtMs: now,
    }),
  ], { serverTimeMs: now }), now);

  const folded = store.fold([], now, { normalizeSession });
  const oldSession = folded.find(s => s.sessionId === 'zai-hbt-th-old');
  const newSession = folded.find(s => s.sessionId === 'zai-hbt-th-new');
  assert.equal(oldSession.sessionEndedAt, now);
  assert.equal(newSession.supersedes, 'zai-hbt-th-old');

  // Verify AgentManager emits agent:superseded exactly once per (fromId, toId)
  const world = new World();
  const manager = new AgentManager(world, { clock: () => now });
  const events = [];
  const off = eventBus.on('agent:superseded', payload => events.push(payload));
  try {
    manager.handleWebSocketMessage({ sessions: [normalizeSession({ ...oldSession, sessionEndedAt: null })] });
    assert.equal(world.agents.has('zai-hbt-th-old'), true);
    manager.handleWebSocketMessage({ sessions: folded });
    manager.handleWebSocketMessage({ sessions: folded });
    assert.equal(events.length, 1);
    assert.equal(events[0].fromId, 'zai-hbt-th-old');
    assert.equal(events[0].toId, 'zai-hbt-th-new');
    assert.equal(events[0].agent.id, 'zai-hbt-th-new');
    assert.equal(world.agents.has('zai-hbt-th-old'), false, 'superseded old villager removed via sessionEndedAt');
  } finally {
    off();
    manager.stop();
  }
});

test('v1 ignores old and repeated frames without extending freshness or resurrecting removals', () => {
  let now = 1_750_000_000_000;
  const store = new HobotnicaPushStore({ now: () => now });
  const worker = makeAgent({ provider: 'zai' });
  const send = overrides => store.ingest(makeSnapshot([worker], overrides));
  send({ seq: 1 });
  send({ type: 'delta', seq: 3, removes: [worker.key] });
  const expiry = store.nextExpiryAt();
  now += 5_000;
  for (const frame of [
    { type: 'delta', seq: 2, upserts: [worker] },
    { type: 'delta', seq: 3, upserts: [worker] },
    { seq: 1 },
    { type: 'heartbeat', seq: 2 },
  ]) {
    assert.equal(send(frame).changed, false);
    assert.deepEqual(store.fold([]), []);
    assert.equal(store.nextExpiryAt(), expiry);
  }

  // Legacy frames apply in arrival order without rewinding the numbered stream.
  send({ type: 'delta', seq: undefined, upserts: [worker] });
  assert.equal(send({ type: 'clear', seq: 2 }).changed, false);
  assert.equal(store.fold([]).length, 1);
  send({ type: 'clear', seq: 4 });
  assert.equal(send({ seq: 3 }).changed, false);
  assert.deepEqual(store.fold([]), []);
});

test('v1 starts at zero, resets once per boot and ignores late traffic from retired boots', () => {
  let now = 1_750_000_000_000;
  const store = new HobotnicaPushStore({ now: () => now });
  const worker = makeAgent({ provider: 'zai' });
  store.ingest(makeSnapshot([], { seq: 100 }));
  store.ingest(makeSnapshot([worker], { bootId: 'boot-2', seq: 0 }));
  const expiry = store.nextExpiryAt();
  now += 500;
  for (const type of ['snapshot', 'delta', 'heartbeat', 'clear']) {
    const frame = makeSnapshot([], { type, seq: 101, removes: [worker.key] });
    assert.equal(store.ingest(frame).changed, false);
  }
  assert.equal(store.ingest(makeSnapshot([worker], { bootId: 'boot-2', seq: 0 })).changed, false);
  assert.equal(store.nextExpiryAt(), expiry);
  assert.equal(store.fold([]).length, 1);
  store.ingest(makeSnapshot([], { type: 'clear', bootId: 'boot-2', seq: 1 }));
  assert.deepEqual(store.fold([]), []);
});

test('rejected v1 envelopes cannot evict, reset, refresh or advance an instance', () => {
  let now = 1_750_000_000_000;
  const store = new HobotnicaPushStore({ now: () => now });
  const worker = makeAgent({ provider: 'zai', recentMessages: [{ content: 'Still here' }] });
  store.ingest(makeSnapshot([worker]));
  const before = store.fold([]);
  const expiry = store.nextExpiryAt();
  now += 500;
  for (const invalid of [
    { agents: null, bootId: 'new' },
    { totalChunks: 0, bootId: 'new' },
    { type: 'delta', removes: {}, bootId: 'new' },
    { type: 'delta', upserts: null },
    { type: 'delta', instanceId: 'another' },
  ]) {
    assert.throws(() => store.ingest(makeSnapshot([], { seq: 99, ...invalid })), { code: /^INVALID_/ });
    assert.equal(store.instanceCount, 1);
    assert.equal(store.nextExpiryAt(), expiry);
    assert.equal(store.getDetail('zai', before[0].sessionId).messages[0].content, 'Still here');
  }
  assert.equal(store.fold([])[0].sessionId, before[0].sessionId);
  assert.equal(store.ingest(makeSnapshot([], { seq: 2 })).committed, true);
  assert.deepEqual(store.fold([]), []);
});

test('v1 assembles each chunk once and a newer delta invalidates incomplete snapshots', () => {
  let now = 1_750_000_000_000;
  const store = new HobotnicaPushStore({ now: () => now });
  const first = makeAgent({ provider: 'zai' });
  const second = makeAgent({ provider: 'zai', key: 'second', owningThreadId: 'two' });
  const chunk = (seq, chunkIndex, agent) => store.ingest(makeSnapshot([agent], {
    seq, snapshotId: 'parts', chunkIndex, totalChunks: 2,
  }));
  assert.equal(chunk(1, 1, second).committed, false);
  const expiry = store.nextExpiryAt();
  now += 100;
  assert.equal(chunk(1, 1, first).committed, false);
  assert.equal(store.ingest(makeSnapshot([], { snapshotId: 'other', totalChunks: 2 })).committed, false);
  assert.equal(store.ingest(makeSnapshot([], { snapshotId: 'parts', totalChunks: 3 })).committed, false);
  assert.equal(store.nextExpiryAt(), expiry);
  assert.equal(chunk(1, 0, first).committed, true);
  assert.equal(store.fold([]).length, 2);
  assert.equal(chunk(1, 0, first).committed, false);
  assert.equal(chunk(1, 1, second).committed, false);

  assert.equal(chunk(2, 0, first).committed, false);
  store.ingest(makeSnapshot([], { type: 'delta', seq: 3, removes: [first.key] }));
  assert.equal(chunk(2, 1, second).committed, false);
  assert.deepEqual(store.fold([]).map(s => s.sessionId), ['zai-hbt-two']);
  assert.equal(chunk(4, 1, second).committed, false, 'no mixing with old partial snapshots');
  assert.equal(chunk(4, 0, first).committed, true);

  assert.equal(chunk(undefined, 0, first).committed, false);
  store.ingest(makeSnapshot([], { type: 'delta', seq: undefined, removes: [first.key] }));
  assert.equal(chunk(undefined, 1, second).committed, false);
  assert.deepEqual(store.fold([]).map(s => s.sessionId), ['zai-hbt-two']);
});

test('instance isolation, bootId reset, chunked snapshot atomic commit, and 30s/60s TTL + SessionResidency', () => {
  let clock = 1_750_000_000_000;
  const store = new HobotnicaPushStore({ now: () => clock });

  // Multi-chunk snapshot commits atomically only when all chunks arrive
  const c0 = store.ingest(makeSnapshot(
    [makeAgent({ key: 'dev-1', owningThreadId: 'th-dev-1', providerDriver: 'zai', model: 'glm-5.4', updatedAtMs: clock })],
    { instanceId: 'dev', bootId: 'b-dev', snapshotId: 's1', chunkIndex: 0, totalChunks: 2, serverTimeMs: clock },
  ), clock);
  assert.equal(c0.committed, false);
  assert.equal(store.fold([], clock, { normalizeSession }).length, 0, 'incomplete chunked snapshot not committed');

  const c1 = store.ingest(makeSnapshot(
    [makeAgent({ key: 'dev-2', owningThreadId: 'th-dev-2', providerDriver: 'zai', model: 'glm-5.4', updatedAtMs: clock })],
    { instanceId: 'dev', bootId: 'b-dev', snapshotId: 's1', chunkIndex: 1, totalChunks: 2, serverTimeMs: clock },
  ), clock);
  assert.equal(c1.committed, true);
  assert.equal(store.fold([], clock, { normalizeSession }).length, 2);

  // Prod instance stays isolated from dev bootId reset
  store.ingest(makeSnapshot(
    [makeAgent({ key: 'prod-1', owningThreadId: 'th-prod-1', providerDriver: 'zai', model: 'glm-5.4', updatedAtMs: clock })],
    { instanceId: 'prod', bootId: 'b-prod', mode: 'prod', serverTimeMs: clock },
  ), clock);
  assert.equal(store.fold([], clock, { normalizeSession }).length, 3);

  // Changing dev bootId wipes only dev entries
  store.ingest({
    protocol: 'hobotnica-telemetry.v1',
    type: 'heartbeat',
    instanceId: 'dev',
    bootId: 'b-dev-2',
    seq: 1,
    mode: 'dev',
    serverTimeMs: clock,
    activeCount: 0,
  }, clock);
  const afterReset = store.fold([], clock, { normalizeSession });
  assert.deepEqual(afterReset.map(s => s.sessionId), ['zai-hbt-th-prod-1']);

  // Also test disk-backed + push-only across 30s stale and 60s drop TTL
  const diskClaude = normalizeSession({
    sessionId: 'claude-ttl-1',
    provider: 'claude',
    lastActivity: clock,
    turnState: 'working',
  });
  store.ingest(makeSnapshot([
    makeAgent({ key: 'prod-glm', owningThreadId: 'th-prod-1', providerDriver: 'zai', model: 'glm-5.4', phase: 'tool_running', activeToolName: 'Bash', updatedAtMs: clock }),
    makeAgent({ key: 'prod-claude', owningThreadId: 'th-prod-c', providerDriver: 'claudeAgent', nativeSessionId: 'claude-ttl-1', phase: 'tool_running', activeToolName: 'Edit', updatedAtMs: clock }),
  ], { instanceId: 'prod', bootId: 'b-prod', mode: 'prod', seq: 2, serverTimeMs: clock }), clock);

  const residency = new SessionResidency();
  const freshFold = store.fold([diskClaude], clock, { normalizeSession });
  const freshMerged = residency.merge(freshFold, clock);
  assert.equal(freshMerged.length, 2);
  assert.equal(residency.size, 1, 'SessionResidency admits overlaid disk-backed sessions but not push-only zai-hbt-*');
  assert.equal(residency._residents.has('claude-ttl-1'), true);
  assert.equal(residency._residents.has('zai-hbt-th-prod-1'), false);

  // At 31s (> PUSH_STALE_TTL_MS): disk-backed drops push overlay; push-only becomes stale
  clock += PUSH_STALE_TTL_MS + 1000;
  const staleFold = store.fold([diskClaude], clock, { normalizeSession });
  assert.equal(staleFold.find(s => s.sessionId === 'claude-ttl-1')?.signalSource, 'transcript', 'disk session drops stale push overlay at 30s');
  const staleGlm = staleFold.find(s => s.sessionId === 'zai-hbt-th-prod-1');
  assert.equal(staleGlm.freshness.state, 'stale');
  assert.equal(staleGlm.signalStale, true);

  // At 61s (> PUSH_DROP_TTL_MS): push-only drops completely, and residency does NOT resurrect it
  clock += PUSH_DROP_TTL_MS - PUSH_STALE_TTL_MS;
  const droppedFold = store.fold([diskClaude], clock, { normalizeSession });
  assert.equal(droppedFold.some(s => s.sessionId === 'zai-hbt-th-prod-1'), false);
  const droppedMerged = residency.merge(droppedFold, clock);
  assert.equal(droppedMerged.some(s => s.sessionId === 'zai-hbt-th-prod-1'), false);
});

test('waitAudience operator rings Bell Lane with redacted promptDetail even on delegate; parent never rings Bell Lane', () => {
  const now = 1_750_000_000_000;
  const store = new HobotnicaPushStore({ now: () => now });
  assert.equal(normalizeSignalSource('push'), 'push');

  store.ingest(makeSnapshot([
    makeAgent({
      key: 'root-agent',
      owningThreadId: 'th-root',
      providerDriver: 'zai',
      model: 'glm-5.4',
      updatedAtMs: now,
    }),
    makeAgent({
      key: 'del-operator',
      subagentId: 'sub-op',
      owningThreadId: 'th-root',
      parentThreadId: 'th-root',
      childThreadId: 'th-op',
      origin: 'app_owned',
      providerDriver: 'zai',
      model: 'glm-5.4',
      phase: 'awaiting_approval',
      turnState: 'awaiting_input',
      waitAudience: 'operator',
      pendingActions: [
        {
          kind: 'question',
          targetThreadId: 'th-op',
          audience: 'operator',
          summary: 'Approve deploy with api_key=supersecretvalue123456789012345678901234567890?',
          awaitingSinceMs: now - 2000,
        },
      ],
      updatedAtMs: now,
    }),
    makeAgent({
      key: 'del-parent',
      subagentId: 'sub-par',
      owningThreadId: 'th-root',
      parentThreadId: 'th-root',
      childThreadId: 'th-par',
      origin: 'app_owned',
      providerDriver: 'zai',
      model: 'glm-5.4',
      phase: 'awaiting_approval',
      turnState: 'awaiting_input',
      waitAudience: 'parent',
      pendingActions: [
        {
          kind: 'question',
          targetThreadId: 'th-par',
          audience: 'parent',
          summary: 'Waiting for parent orchestrator reply',
          awaitingSinceMs: now - 2000,
        },
      ],
      updatedAtMs: now,
    }),
  ], { serverTimeMs: now }), now);

  const folded = store.fold([], now, { normalizeSession });
  const op = folded.find(s => s.sessionId === 'zai-hbt-th-op');
  const par = folded.find(s => s.sessionId === 'zai-hbt-th-par');

  assert.equal(op.parentSessionId, 'zai-hbt-th-root');
  assert.equal(op.turnState, 'tool_pending');
  assert.equal(op.waitReason, 'question', 'escalated operator question survives withoutLauncherWait');
  assert.equal(op.signalSource, 'push');
  assert.match(op.promptDetail, /api_key=\[REDACTED\]/);
  assert.doesNotMatch(op.promptDetail, /supersecretvalue/);
  assert.equal(resolveAgentStatus(op, { now }), AgentStatus.WAITING_ON_USER);

  assert.equal(par.waitReason, null, 'parent wait never sets waitReason');
  assert.equal(par.promptDetail, undefined);
  assert.notEqual(resolveAgentStatus(par, { now }), AgentStatus.WAITING_ON_USER);
});

test('AntigravityAdapter discovers both Hobotnica userdata and fallback ACP roots without querying stock ~/.t3 SQLite', {
  skip: !nodeSqlite?.DatabaseSync && 'node:sqlite unavailable',
}, () => {
  const tmp = makeTempDir('cv-hobotnica-agy-');
  const savedHome = process.env.HOME;
  const savedHobotnicaHome = process.env.HOBOTNICA_HOME;
  const savedRoot = process.env.CLAUDEVILLE_ANTIGRAVITY_DIR;
  try {
    process.env.HOME = tmp;
    const hobotnicaHome = path.join(tmp, 'custom-hobotnica');
    process.env.HOBOTNICA_HOME = hobotnicaHome;
    delete process.env.CLAUDEVILLE_ANTIGRAVITY_DIR;
    t3code.clearT3Cache();

    const t3Root = path.join(tmp, '.t3', 'userdata', 'providers', 'antigravity', 't3-inst', 'antigravity-acp');
    const hbtUserdataRoot = path.join(hobotnicaHome, 'userdata', 'providers', 'antigravity', 'hbt-prod', 'antigravity-acp');
    const hbtFallbackRoot = path.join(hobotnicaHome, 'providers', 'antigravity', 'hbt-direct', 'antigravity-acp');
    fs.mkdirSync(t3Root, { recursive: true });
    fs.mkdirSync(hbtUserdataRoot, { recursive: true });
    fs.mkdirSync(hbtFallbackRoot, { recursive: true });

    const adapter = new AntigravityAdapter();
    const dirs = adapter._surfaceDirs();
    assert.ok(dirs.includes(t3Root), 'keeps stock ~/.t3 antigravity-acp dir');
    assert.ok(dirs.includes(hbtUserdataRoot), 'discovers $HOBOTNICA_HOME/userdata/providers/antigravity/<inst>/antigravity-acp');
    assert.ok(dirs.includes(hbtFallbackRoot), 'discovers $HOBOTNICA_HOME/providers/antigravity/<inst>/antigravity-acp');

    // Create a stock ~/.t3 SQLite DB that maps conv-hbt-1 to a bogus T3 rename —
    // Hobotnica root must NOT query stock T3 SQLite for its conversations!
    const dbPath = path.join(tmp, '.t3', 'userdata', 'statev2.sqlite');
    const db = new nodeSqlite.DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE orchestration_v2_projection_threads (
        thread_id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        payload_json TEXT NOT NULL
      );
      CREATE TABLE orchestration_v2_projection_run_attempts (
        attempt_id TEXT PRIMARY KEY,
        thread_id TEXT NOT NULL,
        provider TEXT NOT NULL,
        payload_json TEXT NOT NULL
      );
    `);
    db.prepare('INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, ?)').run(
      'th-t3-collision',
      'WRONG-T3-TITLE',
      JSON.stringify({ titleRenamed: true, lineage: { parentThreadId: 'th-other', relationshipToParent: 'subagent' } }),
    );
    db.prepare('INSERT INTO orchestration_v2_projection_run_attempts VALUES (?, ?, ?, ?)').run(
      'att-1',
      'th-t3-collision',
      'antigravity',
      JSON.stringify({ nativeThreadId: 'conv-hbt-1' }),
    );
    db.close();

    const now = Date.now();
    const transcriptPath = path.join(hbtUserdataRoot, 'brain', 'conv-hbt-1', '.system_generated', 'logs', 'transcript.jsonl');
    fs.mkdirSync(path.dirname(transcriptPath), { recursive: true });
    fs.writeFileSync(transcriptPath, [
      JSON.stringify({
        type: 'USER_INPUT',
        timestamp: new Date(now - 2000).toISOString(),
        userInput: { items: [{ text: 'Work in Hobotnica' }], workspaceUris: ['file:///work/hobotnica'] },
      }),
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        timestamp: new Date(now - 1000).toISOString(),
        plannerResponse: { model: 'gemini-4-neon', response: 'Done.' },
      }),
    ].join('\n') + '\n');

    const sessions = adapter.getActiveSessions(60_000);
    const found = sessions.find(s => s.sessionId === 'antigravity-conv-hbt-1');
    assert.ok(found, 'discovers conversation inside Hobotnica userdata antigravity-acp');
    assert.notEqual(found.agentName, 'WRONG-T3-TITLE', 'Hobotnica root never reads stock ~/.t3 SQLite');
    assert.equal(found.parentSessionId ?? null, null, 'Hobotnica root never attaches stock T3 lineage');
  } finally {
    if (savedHome === undefined) delete process.env.HOME;
    else process.env.HOME = savedHome;
    if (savedHobotnicaHome === undefined) delete process.env.HOBOTNICA_HOME;
    else process.env.HOBOTNICA_HOME = savedHobotnicaHome;
    if (savedRoot !== undefined) process.env.CLAUDEVILLE_ANTIGRAVITY_DIR = savedRoot;
    t3code.clearT3Cache();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Opus B1: overlaid disk Claude/Codex awaiting operator approval stays resident at 190s while push-only zai-hbt-* drops at 60s', () => {
  let clock = 1_750_000_000_000;
  const store = new HobotnicaPushStore({ now: () => clock });
  const residency = new SessionResidency();

  const diskClaude = normalizeSession({
    sessionId: 'claude-approval-190',
    provider: 'claude',
    project: '/work/repo',
    lastActivity: clock,
    turnState: 'working',
    freshness: { state: 'fresh', observedAt: clock, ageMs: 0 },
  });
  const diskCodex = normalizeSession({
    sessionId: 'codex-2026-11-27T12-00-00-approval-190',
    provider: 'codex',
    agentId: 'approval-190',
    project: '/work/repo',
    lastActivity: clock,
    turnState: 'working',
    freshness: { state: 'fresh', observedAt: clock, ageMs: 0 },
  });

  store.ingest(makeSnapshot([
    makeAgent({
      key: 'k-claude-approval',
      owningThreadId: 'th-claude-approval',
      providerDriver: 'claudeAgent',
      nativeSessionId: 'claude-approval-190',
      phase: 'awaiting_approval',
      waitAudience: 'operator',
      pendingActions: [
        { kind: 'approval', audience: 'operator', summary: 'Approve rm -rf build', awaitingSinceMs: clock },
      ],
      updatedAtMs: clock,
    }),
    makeAgent({
      key: 'k-codex-approval',
      owningThreadId: 'th-codex-approval',
      providerDriver: 'codex',
      nativeSessionId: 'approval-190',
      rolloutPath: '/home/u/.codex/sessions/2026/11/27/rollout-2026-11-27T12-00-00-approval-190.jsonl',
      phase: 'awaiting_approval',
      waitAudience: 'operator',
      pendingActions: [
        { kind: 'approval', audience: 'operator', summary: 'Approve deploy', awaitingSinceMs: clock },
      ],
      updatedAtMs: clock,
    }),
    makeAgent({
      key: 'k-glm-pushonly',
      owningThreadId: 'th-glm-pushonly',
      providerDriver: 'acp-registry',
      model: 'glm-5.4',
      phase: 'awaiting_approval',
      waitAudience: 'operator',
      pendingActions: [
        { kind: 'approval', audience: 'operator', summary: 'GLM push-only approval', awaitingSinceMs: clock },
      ],
      updatedAtMs: clock,
    }),
  ], { serverTimeMs: clock }), clock);

  const initialFold = store.fold([diskClaude, diskCodex], clock, { normalizeSession });
  const overlaidClaude = initialFold.find(s => s.sessionId === 'claude-approval-190');
  const overlaidCodex = initialFold.find(s => s.sessionId === 'codex-2026-11-27T12-00-00-approval-190');
  const syntheticGlm = initialFold.find(s => s.sessionId === 'zai-hbt-th-glm-pushonly');
  assert.equal(overlaidClaude.hobotnica.pushOnly, false);
  assert.equal(overlaidCodex.hobotnica.pushOnly, false);
  assert.equal(syntheticGlm.hobotnica.pushOnly, true);

  const merged0 = residency.merge(initialFold, clock);
  assert.equal(merged0.length, 3);
  assert.equal(residency.size, 2, 'only overlaid disk-backed sessions are admitted to residency');

  // After 61s: push-only GLM drops cleanly via 60s TTL and is never resurrected by residency
  clock += PUSH_DROP_TTL_MS + 1000;
  const fold61 = store.fold([diskClaude, diskCodex], clock, { normalizeSession });
  assert.equal(fold61.some(s => s.sessionId === 'zai-hbt-th-glm-pushonly'), false);

  // Advance to 190s (> 2-minute active threshold): disk adapters stop returning idle-on-approval transcripts
  clock += 129_000;
  const fold190 = store.fold([], clock, { normalizeSession });
  assert.equal(fold190.length, 0);
  const merged190 = residency.merge(fold190, clock);

  const residentClaude = merged190.find(s => s.sessionId === 'claude-approval-190');
  const residentCodex = merged190.find(s => s.sessionId === 'codex-2026-11-27T12-00-00-approval-190');
  assert.ok(residentClaude, 'overlaid disk Claude waiting on operator approval remains resident after 190s');
  assert.equal(residentClaude.resident, true);
  assert.equal(residentClaude.waitReason, 'approval');
  assert.ok(residentCodex, 'overlaid disk Codex waiting on operator approval remains resident after 190s');
  assert.equal(residentCodex.resident, true);
  assert.equal(residentCodex.waitReason, 'approval');
  assert.equal(merged190.some(s => s.sessionId === 'zai-hbt-th-glm-pushonly'), false, 'push-only zai-hbt-* stays dropped');
});

test('Astra M4 & Opus M2: generic ACP non-GLM entries are never classified as zai or synthesized as GLM villagers', () => {
  assert.equal(normalizeProvider({ providerDriver: 'acp', model: 'Gemini via ACP', providerInstanceId: 'gemini-acp' }), null);
  assert.equal(normalizeProvider({ providerDriver: 'acp-registry', model: 'gemini-2.5-pro', providerInstanceId: 'gemini' }), null);
  assert.equal(normalizeProvider({ providerDriver: 'acpregistry', model: 'replay', providerInstanceId: 'replay' }), null);
  assert.equal(normalizeProvider({ providerDriver: 'replay', model: 'replay' }), null);
  assert.equal(normalizeProvider({ providerDriver: 'acp' }), null);
  assert.equal(normalizeProvider({ providerDriver: 'acp-registry', provider: 'zai', model: 'custom-model' }), 'zai');
  assert.equal(normalizeProvider({ providerDriver: 'acpregistry', model: 'z-ai/glm-5' }), 'zai');
  assert.equal(normalizeProvider({ providerDriver: 'acp', providerInstanceId: 'acpregistry_zai' }), 'zai');
  assert.equal(normalizeProvider({ providerDriver: 'acp', providerInstanceId: 'banzai-runner', model: 'gemini' }), null);

  const now = 1_750_000_000_000;
  const store = new HobotnicaPushStore({ now: () => now });
  store.ingest(makeSnapshot([
    makeAgent({
      key: 'acp-gemini',
      owningThreadId: 'th-acp-gemini',
      providerDriver: 'acp-registry',
      providerInstanceId: 'gemini-via-acp',
      model: 'Gemini via ACP',
      updatedAtMs: now,
    }),
    makeAgent({
      key: 'acp-replay',
      owningThreadId: 'th-acp-replay',
      providerDriver: 'acp',
      providerInstanceId: 'replay',
      model: 'replay',
      updatedAtMs: now,
    }),
  ], { serverTimeMs: now }), now);

  const folded = store.fold([], now, { normalizeSession });
  assert.equal(folded.length, 0, 'non-GLM ACP entries must never be synthesized as GLM villagers');
});

test('Astra M5 & Fable Minor: two-delta supersedes handoff resolves via tombstones without touching unrelated disk sessions', () => {
  let clock = 1_750_000_000_000;
  const store = new HobotnicaPushStore({ now: () => clock });
  const unrelatedDisk = normalizeSession({
    sessionId: 'claude-unrelated-999',
    provider: 'claude',
    lastActivity: clock - 1000,
    turnState: 'working',
  });

  // Initial snapshot with oldKey
  store.ingest(makeSnapshot([
    makeAgent({
      key: 'old-glm-key',
      subagentId: 'sub-old-1',
      owningThreadId: 'th-old-glm',
      providerDriver: 'zai',
      model: 'glm-5.4',
      updatedAtMs: clock,
    }),
  ], { seq: 1, serverTimeMs: clock }), clock);
  store.fold([unrelatedDisk], clock, { normalizeSession });

  // Delta 1: remove oldKey
  clock += 1000;
  store.ingest({
    protocol: 'hobotnica-telemetry.v1',
    type: 'delta',
    instanceId: 'inst-dev',
    bootId: 'boot-1',
    seq: 2,
    mode: 'dev',
    serverTimeMs: clock,
    removes: ['old-glm-key'],
  }, clock);

  // Delta 2: upsert successor referencing oldKey + another agent attempting raw unrelated supersedes
  clock += 1000;
  store.ingest({
    protocol: 'hobotnica-telemetry.v1',
    type: 'delta',
    instanceId: 'inst-dev',
    bootId: 'boot-1',
    seq: 3,
    mode: 'dev',
    serverTimeMs: clock,
    upserts: [
      makeAgent({
        key: 'new-glm-key',
        subagentId: 'sub-new-1',
        owningThreadId: 'th-new-glm',
        supersedes: 'old-glm-key',
        providerDriver: 'zai',
        model: 'glm-5.4',
        updatedAtMs: clock,
      }),
      makeAgent({
        key: 'rogue-glm-key',
        owningThreadId: 'th-rogue-glm',
        supersedes: 'claude-unrelated-999',
        providerDriver: 'zai',
        model: 'glm-5.4',
        updatedAtMs: clock,
      }),
    ],
  }, clock);

  const folded = store.fold([unrelatedDisk], clock, { normalizeSession });
  const successor = folded.find(s => s.sessionId === 'zai-hbt-th-new-glm');
  const rogue = folded.find(s => s.sessionId === 'zai-hbt-th-rogue-glm');
  const unrelatedAfter = folded.find(s => s.sessionId === 'claude-unrelated-999');

  assert.equal(successor.supersedes, 'zai-hbt-th-old-glm', 'two-delta supersedes resolves via tombstones');
  assert.equal(rogue.supersedes, null, 'unmapped raw supersedes string is ignored');
  assert.equal(unrelatedAfter.sessionEndedAt, null, 'unrelated disk session is never marked ended by raw supersedes');

  // Also verify two-delta handoff when remove happens BEFORE any intermediate fold
  clock += 1000;
  store.ingest({
    protocol: 'hobotnica-telemetry.v1',
    type: 'delta',
    instanceId: 'inst-dev',
    bootId: 'boot-1',
    seq: 4,
    mode: 'dev',
    serverTimeMs: clock,
    upserts: [
      makeAgent({
        key: 'unfolded-old-key',
        owningThreadId: 'th-unfolded-old',
        providerDriver: 'zai',
        model: 'glm-5.4',
        updatedAtMs: clock,
      }),
    ],
  }, clock);
  store.ingest({
    protocol: 'hobotnica-telemetry.v1',
    type: 'delta',
    instanceId: 'inst-dev',
    bootId: 'boot-1',
    seq: 5,
    mode: 'dev',
    serverTimeMs: clock + 500,
    removes: ['unfolded-old-key'],
  }, clock + 500);
  store.ingest({
    protocol: 'hobotnica-telemetry.v1',
    type: 'delta',
    instanceId: 'inst-dev',
    bootId: 'boot-1',
    seq: 6,
    mode: 'dev',
    serverTimeMs: clock + 1000,
    upserts: [
      makeAgent({
        key: 'unfolded-new-key',
        owningThreadId: 'th-unfolded-new',
        supersedes: 'unfolded-old-key',
        providerDriver: 'zai',
        model: 'glm-5.4',
        updatedAtMs: clock + 1000,
      }),
    ],
  }, clock + 1000);
  const folded2 = store.fold([], clock + 1000, { normalizeSession });
  const successor2 = folded2.find(s => s.sessionId === 'zai-hbt-th-unfolded-new');
  assert.equal(successor2.supersedes, 'zai-hbt-th-unfolded-old', 'remove before fold still records tombstone');
});

test('Opus M3, Opus M4 & Fable Minor: GLM root vs pre-child delegate IDs stay distinct, pre-fold focus matches, and root clears hobotnica.subagentId/childThreadId', () => {
  const now = 1_750_000_000_000;
  const store = new HobotnicaPushStore({ now: () => now });

  store.ingest(makeSnapshot([
    makeAgent({
      key: 'k-glm-root',
      origin: 'root',
      owningThreadId: 'th-shared-root',
      childThreadId: 'stale-root-child-id',
      subagentId: 'sub-root-noise',
      providerDriver: 'acp-registry',
      model: 'glm-5.4',
      updatedAtMs: now,
    }),
    makeAgent({
      key: 'k-glm-prechild-1',
      origin: 'app_owned',
      owningThreadId: 'th-shared-root',
      parentThreadId: 'th-shared-root',
      childThreadId: null,
      subagentId: 'sub-prechild-1',
      providerDriver: 'acp-registry',
      model: 'glm-5.4',
      updatedAtMs: now,
    }),
    makeAgent({
      key: 'k-glm-prechild-2',
      origin: 'app_owned',
      owningThreadId: 'th-shared-root',
      parentThreadId: 'th-shared-root',
      childThreadId: null,
      subagentId: null,
      providerDriver: 'acp-registry',
      model: 'glm-5.4',
      updatedAtMs: now,
    }),
    makeAgent({
      key: 'k-glm-child-with-thread',
      origin: 'app_owned',
      owningThreadId: 'th-shared-root',
      parentThreadId: 'th-shared-root',
      childThreadId: 'th-real-child',
      subagentId: 'sub-real-child',
      providerDriver: 'acp-registry',
      model: 'glm-5.4',
      updatedAtMs: now,
    }),
  ], { serverTimeMs: now }), now);

  // Pre-fold focus resolution must match post-fold synthesized canonical IDs
  assert.equal(store.resolveCanonicalId({ threadId: 'th-shared-root' }), 'zai-hbt-th-shared-root');
  assert.equal(store.resolveCanonicalId({ threadId: 'th-shared-root', subagentId: 'sub-prechild-1' }), 'zai-hbt-sub-prechild-1');
  assert.equal(store.resolveCanonicalId({ threadId: 'th-real-child', subagentId: 'sub-real-child' }), 'zai-hbt-th-real-child');

  const folded = store.fold([], now, { normalizeSession });
  assert.equal(folded.length, 4, 'root and pre-child delegates must never collide');
  const ids = new Set(folded.map(s => s.sessionId));
  assert.deepEqual(ids, new Set([
    'zai-hbt-th-shared-root',
    'zai-hbt-sub-prechild-1',
    'zai-hbt-k-glm-prechild-2',
    'zai-hbt-th-real-child',
  ]));

  const root = folded.find(s => s.sessionId === 'zai-hbt-th-shared-root');
  const preChild1 = folded.find(s => s.sessionId === 'zai-hbt-sub-prechild-1');
  const realChild = folded.find(s => s.sessionId === 'zai-hbt-th-real-child');

  assert.equal(root.hobotnica.subagentId, null, 'Opus M4: root villager clears hobotnica.subagentId');
  assert.equal(root.hobotnica.childThreadId, null, 'Opus M4: root villager clears hobotnica.childThreadId');
  assert.equal(preChild1.parentSessionId, 'zai-hbt-th-shared-root');
  assert.equal(preChild1.hobotnica.subagentId, 'sub-prechild-1');
  assert.equal(preChild1.hobotnica.childThreadId, null);
  assert.equal(realChild.hobotnica.subagentId, 'sub-real-child');
  assert.equal(realChild.hobotnica.childThreadId, 'th-real-child');
});

test('a Hobotnica root stays in the village between runs while its GLM delegate works', () => {
  const now = 1_750_000_000_000;
  const store = new HobotnicaPushStore({ now: () => now });
  const root = normalizeSession({ sessionId: 'antigravity-lead', provider: 'antigravity', lastActivity: now });
  const lead = makeAgent({ providerDriver: 'antigravity', nativeSessionId: 'lead' });
  const child = makeAgent({
    key: 'review', origin: 'app_owned', parentThreadId: lead.owningThreadId,
    childThreadId: 'review', providerDriver: 'zai', model: 'glm-5.4',
  });
  const world = new World();
  const manager = new AgentManager(world, { clock: () => now });
  try {
    manager.handleWebSocketMessage({ sessions: [root] });
    for (const [i, phase] of ['completed', 'failed', 'interrupted'].entries()) {
      store.ingest(makeSnapshot([{ ...lead, phase, completedAtMs: now }, child], { seq: i + 1 }), now);
      const sessions = store.fold([root], now, { normalizeSession });
      manager.handleWebSocketMessage({ sessions });
      assert.ok(world.agents.has(root.sessionId), `root disappeared after a ${phase} run`);
      assert.equal(world.agents.get('zai-hbt-review')?.parentSessionId, root.sessionId);
    }
    store.ingest(makeSnapshot([{ ...lead, phase: 'completed', sessionEndedAt: now }], { seq: 4 }), now);
    manager.handleWebSocketMessage({ sessions: store.fold([root], now, { normalizeSession }) });
    assert.equal(world.agents.has(root.sessionId), false, 'an explicit session end removes the root');
  } finally {
    manager.stop();
  }
});

test('only a newer active pushed turn reopens an ended disk worker through AgentManager', t => {
  const now = 1_750_000_000_000;
  t.mock.method(Date, 'now', () => now);
  const end = now - 2_000;
  const store = new HobotnicaPushStore({ now: () => now });
  const world = new World();
  const manager = new AgentManager(world, { clock: () => now });
  t.after(() => manager.stop());
  const disk = ['claude', 'zai'].map(provider => normalizeSession({
    sessionId: provider === 'claude' ? 'claude-id' : 'zai-id',
    provider, sessionEndedAt: end, turnState: 'awaiting_input', lastActivity: end,
  }));
  let seq = 0;
  const check = (overrides, expectedEnd) => {
    const agents = disk.map(({ provider, sessionId }) => makeAgent({
      key: provider, provider, nativeSessionId: sessionId, origin: 'app_owned',
      childThreadId: provider, parentThreadId: 'parent', phase: 'working',
      updatedAtMs: now, ...overrides,
    }));
    store.ingest(makeSnapshot(agents, { seq: ++seq }));
    store.ingest(makeSnapshot([], { type: 'heartbeat', seq: ++seq }));
    const sessions = store.fold(disk, now, { normalizeSession });
    manager.handleWebSocketMessage({ sessions });
    assert.equal(sessions.length, disk.length);
    for (const session of sessions) {
      assert.equal(session.sessionEndedAt, expectedEnd, session.provider);
      if (expectedEnd) assert.equal(world.agents.has(session.sessionId), false);
      else assert.equal(world.agents.get(session.sessionId)?.status, AgentStatus.WORKING);
    }
  };
  check({ startedAtMs: undefined }, end);
  check({ lastTurnActivityAtMs: end }, end);
  check({ lastTurnActivityAtMs: end + 1 }, null);
  check({ lastTurnActivityAtMs: end + 1, sessionEndedAt: now }, now);
  check({ phase: 'tool_running', startedAtMs: end + 1 }, null);
  check({ phase: 'completed', completedAtMs: now, lastTurnActivityAtMs: end + 1 }, now);
  check({ phase: 'idle', lastTurnActivityAtMs: end + 1 }, end);
});

test('completedAtMs ends Hobotnica delegates in terminal phases', () => {
  const now = 1_750_000_000_000;
  const store = new HobotnicaPushStore({ now: () => now });
  const finishedAt = now - 3_000;

  store.ingest(makeSnapshot([
    makeAgent({
      key: 'child-completed',
      origin: 'app_owned',
      owningThreadId: 'th-root',
      parentThreadId: 'th-root',
      childThreadId: 'th-done',
      providerDriver: 'zai',
      model: 'glm-5.4',
      phase: 'completed',
      completedAtMs: finishedAt,
      updatedAtMs: now - 1_000,
    }),
    makeAgent({
      key: 'child-failed',
      origin: 'app_owned',
      owningThreadId: 'th-root',
      parentThreadId: 'th-root',
      childThreadId: 'th-failed',
      providerDriver: 'zai',
      model: 'glm-5.4',
      phase: 'failed',
      completedAtMs: finishedAt,
      updatedAtMs: now - 1_000,
    }),
    makeAgent({
      key: 'child-interrupted',
      origin: 'app_owned',
      owningThreadId: 'th-root',
      parentThreadId: 'th-root',
      childThreadId: 'th-interrupted',
      providerDriver: 'zai',
      model: 'glm-5.4',
      phase: 'interrupted',
      completedAtMs: finishedAt,
      updatedAtMs: now - 1_000,
    }),
    makeAgent({
      key: 'child-idle-not-terminal',
      origin: 'app_owned',
      owningThreadId: 'th-root',
      parentThreadId: 'th-root',
      childThreadId: 'th-idle',
      providerDriver: 'zai',
      model: 'glm-5.4',
      phase: 'idle',
      completedAtMs: finishedAt,
      updatedAtMs: now - 1_000,
    }),
  ], { serverTimeMs: now }), now);

  const folded = store.fold([], now, { normalizeSession });
  assert.equal(folded.find(s => s.sessionId === 'zai-hbt-th-done')?.sessionEndedAt, finishedAt);
  assert.equal(folded.find(s => s.sessionId === 'zai-hbt-th-failed')?.sessionEndedAt, finishedAt);
  assert.equal(folded.find(s => s.sessionId === 'zai-hbt-th-interrupted')?.sessionEndedAt, finishedAt);
  assert.equal(folded.find(s => s.sessionId === 'zai-hbt-th-idle')?.sessionEndedAt, null);
});

test('Fable M1 & Minors: ReDoS payload stays < 200ms, hostile toString object is skipped, timestamps are clamped, and password= is redacted', () => {
  const now = 1_750_000_000_000;
  const store = new HobotnicaPushStore({ now: () => now });
  const redosString = 'a-'.repeat(120_000);

  const startedAt = performance.now();
  const res = store.ingest({
    protocol: 'hobotnica-telemetry.v1',
    type: 'delta',
    instanceId: 'inst-dev',
    bootId: 'boot-1',
    seq: 1,
    mode: 'dev',
    serverTimeMs: now,
    upserts: [
      // Hostile object that throws if String() is called on it
      {
        key: { toString: 1 },
        provider: { toString: 1 },
        providerDriver: { toString: 1 },
        phase: { toString: 1 },
      },
      // ReDoS + future timestamp + password= secret payload
      makeAgent({
        key: 'k-hardened',
        owningThreadId: 'th-hardened',
        providerDriver: 'zai',
        model: 'glm-5.4',
        phase: 'awaiting_approval',
        waitAudience: 'operator',
        promptDetail: `${redosString} password=hunter2`,
        currentActivityLabel: `login password=hunter2 ${redosString}`,
        latestSnippet: `db_password=hunter2 ${redosString}`,
        startedAtMs: 9e15,
        updatedAtMs: 9e15,
        completedAtMs: 9e15,
        workingSet: [{ path: 'src/auth.js', op: 'edit', at: 9e15 }],
        pendingActions: [
          {
            kind: 'approval',
            audience: 'operator',
            summary: `Run auth with password=hunter2 ${redosString}`,
            awaitingSinceMs: 9e15,
          },
        ],
        recentTools: [
          { tool: 'Bash', detail: `curl -u admin password=hunter2 ${redosString}`, ts: 9e15 },
        ],
        recentMessages: [
          { role: 'assistant', text: `Connecting with password=hunter2 ${redosString}`, ts: 9e15 },
        ],
      }),
    ],
  }, now);
  const elapsedMs = performance.now() - startedAt;

  assert.equal(res.accepted, true);
  assert.ok(elapsedMs < 200, `ReDoS ingest must finish in < 200ms, took ${elapsedMs.toFixed(1)}ms`);

  const folded = store.fold([], now, { normalizeSession });
  assert.equal(folded.length, 1, 'malformed entry skipped while valid entry in same delta applied');
  const session = folded[0];
  const maxAllowedTs = now + 60_000;

  assert.ok(session.lastActivity <= maxAllowedTs, 'updatedAtMs clamped to now + 60_000');
  assert.ok(session.turnStartedAt <= maxAllowedTs, 'startedAtMs clamped to now + 60_000');
  assert.ok(session.awaitingSince <= maxAllowedTs, 'awaitingSince clamped to now + 60_000');
  assert.ok(session.workingSet[0].at <= maxAllowedTs, 'workingSet[].at clamped to now + 60_000');

  assert.match(session.promptDetail, /password=\[REDACTED\]/);
  assert.doesNotMatch(session.promptDetail, /hunter2/);
  assert.doesNotMatch(session.lastMessage || '', /hunter2/);

  const detail = store.getDetail('zai', 'zai-hbt-th-hardened');
  assert.ok(detail);
  assert.match(detail.toolHistory[0].detail, /password=\[REDACTED\]/);
  assert.doesNotMatch(detail.toolHistory[0].detail, /hunter2/);
  assert.ok(detail.toolHistory[0].ts <= maxAllowedTs);
  assert.match(detail.messages[0].content, /password=\[REDACTED\]/);
  assert.doesNotMatch(detail.messages[0].content, /hunter2/);
  assert.ok(detail.messages[0].ts <= maxAllowedTs);
});

test('workingSet excludes exec shell commands, canonicalizes in-project absolute paths, deduplicates with disk, and backfills missing project', () => {
  const now = 1_750_000_000_000;
  const store = new HobotnicaPushStore({ now: () => now });
  const { detectCollisions } = require('../../claudeville/services/workingSet.js');

  const diskAgy = normalizeSession({
    sessionId: 'antigravity-ws-1',
    provider: 'antigravity',
    project: null,
    model: 'gemini-4-neon',
    lastActivity: now - 2000,
    turnState: 'working',
    workingSet: [
      { path: 'src/bridge.js', op: 'read', at: now - 2000, source: 'transcript' },
    ],
  });

  store.ingest(makeSnapshot([
    makeAgent({
      key: 'k-agy-ws',
      owningThreadId: 'th-agy-ws',
      providerDriver: 'antigravity',
      nativeSessionId: 'ws-1',
      cwd: '/work/repo',
      workingSet: [
        { path: 'echo "password=supersecret" && ls -la', op: 'exec', at: now - 100 },
        { path: '/work/repo/src/bridge.js', op: 'read', at: now - 500 },
        { path: '/work/repo/src/overlap.js', op: 'read', at: now - 300 },
      ],
      updatedAtMs: now,
    }),
    makeAgent({
      key: 'k-glm-ws',
      subagentId: 'sub-glm-ws',
      owningThreadId: 'th-agy-ws',
      parentThreadId: 'th-agy-ws',
      childThreadId: 'th-glm-ws',
      origin: 'app_owned',
      providerDriver: 'acp-registry',
      model: 'glm-5.4',
      cwd: '/work/repo',
      workingSet: [
        { path: 'curl -H "Authorization: Bearer secret" http://localhost', op: 'exec', at: now - 100 },
        { path: '/work/repo/src/overlap.js', op: 'edit', at: now - 200 },
      ],
      updatedAtMs: now,
    }),
  ], { serverTimeMs: now }), now);

  const folded = store.fold([diskAgy], now, { normalizeSession });
  const agy = folded.find(s => s.sessionId === 'antigravity-ws-1');
  const glm = folded.find(s => s.sessionId === 'zai-hbt-th-glm-ws');

  assert.equal(agy.project, '/work/repo', 'missing disk project backfilled from push cwd');
  assert.deepEqual(
    agy.workingSet.map(item => [item.path, item.op]),
    [['src/overlap.js', 'read'], ['src/bridge.js', 'read']],
    'exec command dropped and absolute path deduplicated against repo-relative disk path',
  );
  assert.deepEqual(
    glm.workingSet.map(item => [item.path, item.op]),
    [['src/overlap.js', 'write']],
    'GLM push workingSet drops exec command and relativizes file path',
  );

  const collisions = detectCollisions(folded, now);
  assert.equal(collisions.length, 1, 'canonicalized push paths detect cross-agent file overlap');
  assert.equal(collisions[0].path, 'src/overlap.js');
  assert.equal(collisions[0].kind, 'read-write');
});

test('Hobotnica statev2.sqlite supplies renamed titles, delegate lineage, and glm-acp sessions while keeping stock ~/.t3 isolated', {
  skip: !nodeSqlite?.DatabaseSync && 'node:sqlite unavailable',
}, () => {
  const tmp = makeTempDir('cv-hobotnica-sqlite-');
  const savedHome = process.env.HOME;
  const savedHobotnicaHome = process.env.HOBOTNICA_HOME;
  const savedRoot = process.env.CLAUDEVILLE_ANTIGRAVITY_DIR;
  const { cleanUserPrompt } = require('../../claudeville/adapters/antigravity.js');
  try {
    process.env.HOME = tmp;
    const hobotnicaHome = path.join(tmp, 'hbt-home');
    process.env.HOBOTNICA_HOME = hobotnicaHome;
    delete process.env.CLAUDEVILLE_ANTIGRAVITY_DIR;
    t3code.clearT3Cache();

    // Put colliding bogus data in stock ~/.t3/userdata/statev2.sqlite
    const t3DbPath = path.join(tmp, '.t3', 'userdata', 'statev2.sqlite');
    fs.mkdirSync(path.dirname(t3DbPath), { recursive: true });
    const t3Db = new nodeSqlite.DatabaseSync(t3DbPath);
    t3Db.exec(`
      CREATE TABLE orchestration_v2_projection_threads (
        thread_id TEXT PRIMARY KEY, title TEXT NOT NULL, default_provider TEXT NOT NULL DEFAULT 'antigravity',
        updated_at TEXT, created_at TEXT, archived_at TEXT, deleted_at TEXT, payload_json TEXT NOT NULL
      );
      CREATE TABLE orchestration_v2_projection_run_attempts (
        attempt_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, provider TEXT NOT NULL, payload_json TEXT NOT NULL
      );
    `);
    t3Db.prepare('INSERT INTO orchestration_v2_projection_threads (thread_id, title, payload_json) VALUES (?, ?, ?)').run(
      'th-t3-bogus', 'WRONG-T3-TITLE', JSON.stringify({ titleRenamed: true }),
    );
    t3Db.prepare('INSERT INTO orchestration_v2_projection_run_attempts VALUES (?, ?, ?, ?)').run(
      'att-t3-bogus', 'th-t3-bogus', 'antigravity', JSON.stringify({ nativeThreadId: 'conv-hbt-root' }),
    );
    t3Db.close();

    // Populate Hobotnica's own statev2.sqlite with renamed root, auto-named child delegate, and glm-acp thread
    const now = Date.now();
    const nowIso = new Date(now).toISOString();
    const hbtDbPath = path.join(hobotnicaHome, 'userdata', 'statev2.sqlite');
    fs.mkdirSync(path.dirname(hbtDbPath), { recursive: true });
    const hbtDb = new nodeSqlite.DatabaseSync(hbtDbPath);
    hbtDb.exec(`
      CREATE TABLE projection_projects (project_id TEXT PRIMARY KEY, title TEXT NOT NULL, workspace_root TEXT NOT NULL);
      CREATE TABLE orchestration_v2_projection_threads (
        thread_id TEXT PRIMARY KEY, project_id TEXT, title TEXT NOT NULL, default_provider TEXT NOT NULL,
        active_provider_thread_id TEXT, created_at TEXT, updated_at TEXT, archived_at TEXT, deleted_at TEXT,
        payload_json TEXT NOT NULL
      );
      CREATE TABLE orchestration_v2_projection_runs (
        run_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, ordinal INTEGER NOT NULL, provider TEXT NOT NULL,
        provider_thread_id TEXT, status TEXT NOT NULL, requested_at TEXT NOT NULL, completed_at TEXT, payload_json TEXT NOT NULL
      );
      CREATE TABLE orchestration_v2_projection_run_attempts (
        attempt_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, run_id TEXT, attempt_ordinal INTEGER DEFAULT 1,
        provider TEXT NOT NULL, payload_json TEXT NOT NULL
      );
      CREATE TABLE orchestration_v2_projection_provider_threads (
        provider_thread_id TEXT PRIMARY KEY, thread_id TEXT, provider TEXT NOT NULL, status TEXT NOT NULL,
        updated_at TEXT NOT NULL, payload_json TEXT NOT NULL, driver TEXT
      );
    `);
    hbtDb.prepare('INSERT INTO projection_projects VALUES (?, ?, ?)').run('proj-1', 'claude-ville', '/work/claude-ville');
    hbtDb.prepare('INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
      'th-hbt-root', 'proj-1', 'Hobotnica-Native-App', 'antigravity', 'pt-root', nowIso, nowIso, null, null,
      JSON.stringify({ titleRenamed: true, lineage: { parentThreadId: null, relationshipToParent: null } }),
    );
    hbtDb.prepare('INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
      'th-hbt-child', 'proj-1', 'Audit CI workflow', 'antigravity', 'pt-child', nowIso, nowIso, null, null,
      JSON.stringify({ titleRenamed: false, lineage: { parentThreadId: 'th-hbt-root', relationshipToParent: 'subagent' } }),
    );
    hbtDb.prepare('INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
      'th-hbt-glm', 'proj-1', 'GLM Renamed Scout', 'glm-acp', 'pt-glm', nowIso, nowIso, null, null,
      JSON.stringify({
        titleRenamed: true,
        modelSelection: { instanceId: 'glm-acp', model: 'glm-5.4', options: [{ id: 'thought_level', value: 'high' }] },
        lineage: { parentThreadId: 'th-hbt-root', relationshipToParent: 'subagent' },
      }),
    );
    hbtDb.prepare('INSERT INTO orchestration_v2_projection_runs VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
      'run-root', 'th-hbt-root', 1, 'antigravity', 'pt-root', 'completed', nowIso, nowIso, JSON.stringify({ startedAt: nowIso }),
    );
    hbtDb.prepare('INSERT INTO orchestration_v2_projection_runs VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
      'run-child', 'th-hbt-child', 1, 'antigravity', 'pt-child', 'running', nowIso, null, JSON.stringify({ startedAt: nowIso }),
    );
    hbtDb.prepare('INSERT INTO orchestration_v2_projection_runs VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
      'run-glm', 'th-hbt-glm', 1, 'glm-acp', 'pt-glm', 'running', nowIso, null, JSON.stringify({ startedAt: nowIso }),
    );
    hbtDb.prepare('INSERT INTO orchestration_v2_projection_run_attempts VALUES (?, ?, ?, ?, ?, ?)').run(
      'att-root', 'th-hbt-root', 'run-root', 1, 'antigravity', JSON.stringify({ nativeThreadId: 'conv-hbt-root' }),
    );
    hbtDb.prepare('INSERT INTO orchestration_v2_projection_run_attempts VALUES (?, ?, ?, ?, ?, ?)').run(
      'att-child', 'th-hbt-child', 'run-child', 1, 'antigravity', JSON.stringify({ nativeThreadId: 'conv-hbt-child' }),
    );
    hbtDb.prepare('INSERT INTO orchestration_v2_projection_run_attempts VALUES (?, ?, ?, ?, ?, ?)').run(
      'att-glm', 'th-hbt-glm', 'run-glm', 1, 'glm-acp', JSON.stringify({ nativeThreadId: 'glm-native-99' }),
    );
    hbtDb.prepare('INSERT INTO orchestration_v2_projection_provider_threads VALUES (?, ?, ?, ?, ?, ?, ?)').run(
      'pt-glm', 'th-hbt-glm', 'glm-acp', 'active', nowIso,
      JSON.stringify({ nativeThreadRef: { driver: 'acpRegistry', nativeId: 'glm-native-99' } }),
      'acpRegistry',
    );
    hbtDb.close();

    // Create Antigravity transcripts inside Hobotnica userdata
    const hbtAcpRoot = path.join(hobotnicaHome, 'userdata', 'providers', 'antigravity', 'hbt-inst', 'antigravity-acp');
    const writeTranscript = (convId, prompt) => {
      const p = path.join(hbtAcpRoot, 'brain', convId, '.system_generated', 'logs', 'transcript.jsonl');
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.writeFileSync(p, [
        JSON.stringify({
          type: 'USER_INPUT',
          created_at: new Date(now - 2000).toISOString(),
          content: prompt,
          workspace_uris: ['file:///work/claude-ville'],
        }),
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          created_at: new Date(now - 1000).toISOString(),
          model: 'gemini-4-neon',
          response: 'Working.',
        }),
      ].join('\n') + '\n');
    };
    const wrappedPrompt = '<USER_REQUEST>\n<hobotnica_instructions>\n## Hobotnica interaction mode: Default\n</hobotnica_instructions>\n\n<user_request>\nCheck session renaming\n</user_request><runtime_info>runtime</runtime_info>\n</USER_REQUEST>';
    writeTranscript('conv-hbt-root', wrappedPrompt);
    writeTranscript('conv-hbt-child', 'Run CI audit');

    const adapter = new AntigravityAdapter();
    const sessions = adapter.getActiveSessions(60_000);
    const root = sessions.find(s => s.sessionId === 'antigravity-conv-hbt-root');
    const child = sessions.find(s => s.sessionId === 'antigravity-conv-hbt-child');

    assert.ok(root, 'root conversation discovered');
    assert.equal(root.agentName, 'Hobotnica-Native-App', 'reads renamed title from Hobotnica statev2.sqlite');
    assert.equal(root.userNamed, true, 'renamed Hobotnica thread sets userNamed: true');
    assert.equal(root.lastPrompt, 'Check session renaming', 'nested <USER_REQUEST>/<hobotnica_instructions> stripped cleanly');
    assert.ok(root.backgroundPending && root.backgroundPending.count >= 2, 'root tracks active Hobotnica delegates');

    const rootDetail = adapter.getSessionDetail('antigravity-conv-hbt-root', '/work/claude-ville');
    assert.equal(rootDetail.agentName, 'Hobotnica-Native-App', 'session detail carries renamed Hobotnica title');

    assert.ok(child, 'child delegate discovered');
    assert.equal(child.parentSessionId, 'antigravity-conv-hbt-root', 'child links to Hobotnica parent');
    assert.equal(child.agentType, 'sub-agent');
    assert.equal(child.subagentKind, 'delegate');
    assert.equal(child.agentName, 'Audit CI workflow');
    assert.equal(child.userNamed, false, 'auto-generated child title stays userNamed: false');

    // GLM-ACP session in Hobotnica DB (`glm-acp` default_provider + `acpRegistry` driver)
    const glmSessions = t3code.readT3AcpGlmSessions(60_000, { now });
    const glm = glmSessions.find(s => s.sessionId === 'zai-glm-native-99');
    assert.ok(glm, 'discovers Hobotnica glm-acp session from statev2.sqlite');
    assert.equal(glm.agentName, 'GLM Renamed Scout');
    assert.equal(glm.userNamed, true);
    assert.equal(glm.parentSessionId, 'antigravity-conv-hbt-root');
    assert.equal(glm.agentType, 'sub-agent');
    assert.equal(glm.subagentKind, 'delegate');

    // Prompt helper unit checks
    assert.equal(cleanUserPrompt(wrappedPrompt), 'Check session renaming');
    assert.equal(t3code.cleanT3UserPrompt(wrappedPrompt), 'Check session renaming');
    assert.equal(cleanUserPrompt('<USER_REQUEST>\n<hobotnica_instructions>\n## Truncated instruction block without closing tag'), null);
  } finally {
    if (savedHome === undefined) delete process.env.HOME;
    else process.env.HOME = savedHome;
    if (savedHobotnicaHome === undefined) delete process.env.HOBOTNICA_HOME;
    else process.env.HOBOTNICA_HOME = savedHobotnicaHome;
    if (savedRoot !== undefined) process.env.CLAUDEVILLE_ANTIGRAVITY_DIR = savedRoot;
    t3code.clearT3Cache();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('hobotnicaPush preserves disk userNamed titles and promotes explicit push titleRenamed', () => {
  const now = 1_750_000_000_000;
  const store = new HobotnicaPushStore({ now: () => now });

  const diskSessions = [
    normalizeSession({
      sessionId: 'antigravity-conv-disk-renamed',
      provider: 'antigravity',
      agentName: 'Hobotnica-Native-App',
      userNamed: true,
      project: '/work/repo',
      model: 'gemini-4-neon',
      lastActivity: now - 2000,
      turnState: 'working',
    }),
    normalizeSession({
      sessionId: 'claude-push-renamed',
      provider: 'claude',
      agentName: 'auto-session-slug',
      userNamed: false,
      project: '/work/repo',
      model: 'claude-sonnet-4-6',
      lastActivity: now - 2000,
      turnState: 'working',
    }),
  ];

  store.ingest(makeSnapshot([
    makeAgent({
      key: 'k-agy-renamed',
      owningThreadId: 'th-agy-renamed',
      providerDriver: 'antigravity',
      nativeSessionId: 'conv-disk-renamed',
      title: 'Hobotnica-Native-App',
      updatedAtMs: now,
    }),
    makeAgent({
      key: 'k-claude-push-renamed',
      owningThreadId: 'th-claude-push-renamed',
      providerDriver: 'claudeAgent',
      nativeSessionId: 'claude-push-renamed',
      title: 'Live Renamed Session',
      titleRenamed: true,
      updatedAtMs: now,
    }),
    makeAgent({
      key: 'k-glm-synth-renamed',
      owningThreadId: 'th-glm-synth-renamed',
      providerDriver: 'acp-registry',
      model: 'glm-5.4',
      title: 'Named GLM',
      titleRenamed: true,
      updatedAtMs: now,
    }),
  ], { serverTimeMs: now }), now);

  const folded = store.fold(diskSessions, now, { normalizeSession });
  const agy = folded.find(s => s.sessionId === 'antigravity-conv-disk-renamed');
  const claude = folded.find(s => s.sessionId === 'claude-push-renamed');
  const glm = folded.find(s => s.sessionId === 'zai-hbt-th-glm-synth-renamed');

  assert.equal(agy.agentName, 'Hobotnica-Native-App');
  assert.equal(agy.userNamed, true, 'disk userNamed: true preserved across push overlay');
  assert.equal(claude.agentName, 'Live Renamed Session');
  assert.equal(claude.userNamed, true, 'push titleRenamed: true overrides non-userNamed disk auto slug');
  assert.equal(glm.agentName, 'Named GLM');
  assert.equal(glm.userNamed, true, 'push titleRenamed: true sets userNamed on synthetic GLM');
});

test('hobotnicaPush clamps future-skewed lastTurnActivityAtMs to MAX_FUTURE_SKEW_MS ceiling', () => {
  const now = 1_750_000_000_000;
  const store = new HobotnicaPushStore({ now: () => now });

  store.ingest(makeSnapshot([
    makeAgent({
      key: 'k-glm-skew',
      owningThreadId: 'th-glm-skew',
      providerDriver: 'zai',
      model: 'glm-5.4',
      updatedAtMs: now - 5_000,
      lastTurnActivityAtMs: now + 3_600_000,
    }),
  ], { serverTimeMs: now }), now);

  const folded = store.fold([], now, { normalizeSession });
  const glm = folded.find(s => s.sessionId === 'zai-hbt-th-glm-skew');
  assert.ok(glm, 'synthetic GLM session present');
  assert.ok(
    glm.lastActivity <= now + 5 * 60_000 && glm.lastActivity >= now,
    `expected future-skewed lastTurnActivityAtMs to be clamped near now, got ${glm.lastActivity}`,
  );
});

test('normalizeProvider maps DeepSeek drivers/hints with word boundaries and preserves GLM precedence', () => {
  // Positive: first-party DeepSeek / DSH drivers and acpregistry_deepseek* hints
  assert.equal(normalizeProvider({ provider: 'deepseek' }), 'deepseek');
  assert.equal(normalizeProvider({ providerDriver: 'deepseek' }), 'deepseek');
  assert.equal(normalizeProvider({ providerDriver: 'DeepSeek' }), 'deepseek');
  assert.equal(normalizeProvider({ providerDriver: 'dsh' }), 'deepseek');
  assert.equal(normalizeProvider({ provider: 'dsh' }), 'deepseek');
  assert.equal(normalizeProvider({ providerDriver: 'acpregistry_deepseek' }), 'deepseek');
  assert.equal(normalizeProvider({ providerDriver: 'acpregistry_deepseek_v4' }), 'deepseek');
  assert.equal(normalizeProvider({ providerDriver: 'custom-deepseek-runner' }), 'deepseek');

  // Positive: ACP drivers with word-bounded deepseek hints in model or instanceId
  assert.equal(normalizeProvider({ providerDriver: 'acpRegistry', model: 'deepseek-flash' }), 'deepseek');
  assert.equal(normalizeProvider({ providerDriver: 'acp-registry', model: 'deepseek-v4-pro' }), 'deepseek');
  assert.equal(normalizeProvider({ providerDriver: 'acp_registry', model: 'deepseek-reasoner' }), 'deepseek');
  assert.equal(normalizeProvider({ providerDriver: 'acpRegistry', providerInstanceId: 'deepseek_work', model: 'default' }), 'deepseek');
  assert.equal(normalizeProvider({ providerDriver: 'acp', providerInstanceId: 'acpregistry_deepseek', model: 'default' }), 'deepseek');
  assert.equal(normalizeProvider({ providerDriver: 'acp_registry', model: 'deepseek/deepseek-flash' }), 'deepseek');

  // Positive: empty driver with word-bounded deepseek hint
  assert.equal(normalizeProvider({ model: 'deepseek-flash' }), 'deepseek');
  assert.equal(normalizeProvider({ providerInstanceId: 'deepseek_work' }), 'deepseek');

  // Negative: non-token substrings must stay rejected
  assert.equal(normalizeProvider({ providerDriver: 'notdeepseek' }), null);
  assert.equal(normalizeProvider({ providerDriver: 'notdeepseek-flash' }), null);
  assert.equal(normalizeProvider({ providerDriver: 'acpRegistry', model: 'notdeepseek-flash' }), null);
  assert.equal(normalizeProvider({ providerDriver: 'acp_registry', providerInstanceId: 'notdeepseek', model: 'default' }), null);
  assert.equal(normalizeProvider({ providerDriver: 'acp', model: 'deepseek123', providerInstanceId: 'mydeepseek' }), null);
  assert.equal(normalizeProvider({ model: 'notdeepseek-flash' }), null);
  assert.equal(normalizeProvider({ providerInstanceId: 'notdeepseek' }), null);

  // GLM precedence preserved over DeepSeek hints on ACP and empty driver
  assert.equal(normalizeProvider({ providerDriver: 'acpRegistry', model: 'glm-5.4', providerInstanceId: 'deepseek_work' }), 'zai');
  assert.equal(normalizeProvider({ providerDriver: 'acp_registry', model: 'deepseek-flash', providerInstanceId: 'glm-agent' }), 'zai');
  assert.equal(normalizeProvider({ model: 'glm-5.4', providerInstanceId: 'deepseek_work' }), 'zai');
});

test('diskless DeepSeek synthesizes root + delegates with model sprite resolution, non-collision with disk ds_*/dsth_*, resolveCanonicalId, and getDetail', () => {
  const now = Date.now();
  hobotnicaPush.clear();
  try {
    const diskDeepseek = normalizeSession({
      sessionId: 'deepseek-dsth_mvt0aaaa_0000000a',
      provider: 'deepseek',
      agentId: 'dsth_mvt0aaaa_0000000a',
      project: '/work/mcp-repo',
      model: 'deepseek-v4-pro',
      lastActivity: now - 2_000,
      turnState: 'working',
    });

    hobotnicaPush.ingest(makeSnapshot([
      makeAgent({
        key: 'k-ds-root',
        origin: 'root',
        owningThreadId: 'th-ds-root',
        subagentId: 'sub-root-ignored',
        childThreadId: 'stale-root-child',
        providerDriver: 'deepseek',
        providerInstanceId: 'deepseek',
        model: 'default',
        nativeSessionId: 'dsh-private-root-uuid',
        title: 'DeepSeek Lead',
        titleRenamed: true,
        teamName: 'Atlas',
        mood: 'working',
        waveId: 'wave-ds-1',
        cwd: '/work/hobotnica',
        phase: 'thinking',
        tokenUsage: { inputTokens: 900, outputTokens: 210, cachedInputTokens: 400 },
        workingSet: [{ path: '/work/hobotnica/src/bridge.ts', op: 'edit', at: now - 300 }],
        recentTools: [{ tool: 'read_file', detail: 'src/bridge.ts', ts: now - 400 }],
        recentMessages: [{ role: 'assistant', content: 'Coordinating DeepSeek wave.', ts: now - 100 }],
        updatedAtMs: now,
      }),
      makeAgent({
        key: 'k-ds-pro',
        origin: 'app_owned',
        owningThreadId: 'th-ds-root',
        parentThreadId: 'th-ds-root',
        childThreadId: 'th-ds-pro',
        subagentId: 'sub-ds-pro',
        providerDriver: 'dsh',
        model: 'deepseek-v4-pro',
        nativeSessionId: 'dsh-private-pro-uuid',
        title: 'DeepSeek Pro Seat',
        teamName: 'Atlas',
        mood: 'reviewing',
        waveId: 'wave-ds-1',
        cwd: '/work/hobotnica',
        phase: 'tool_running',
        activeToolName: 'read_file',
        updatedAtMs: now,
      }),
      makeAgent({
        key: 'k-ds-reasoner',
        origin: 'app_owned',
        owningThreadId: 'th-ds-root',
        parentThreadId: 'th-ds-root',
        childThreadId: null,
        subagentId: 'sub-ds-reasoner',
        providerDriver: 'acpRegistry',
        providerInstanceId: 'deepseek_work',
        model: 'deepseek-reasoner',
        nativeSessionId: null,
        title: 'DeepSeek Reasoner Seat',
        waveId: 'wave-ds-1',
        phase: 'awaiting_approval',
        waitAudience: 'operator',
        pendingActions: [
          { kind: 'approval', audience: 'operator', summary: 'Approve deepseek migration', awaitingSinceMs: now - 1_000 },
        ],
        updatedAtMs: now,
      }),
      makeAgent({
        key: 'k-ds-empty-model',
        origin: 'app_owned',
        owningThreadId: 'th-ds-root',
        parentThreadId: 'th-ds-pro',
        childThreadId: null,
        subagentId: null,
        providerDriver: 'deepseek',
        model: '',
        nativeSessionId: null,
        title: 'DeepSeek Grandchild Flash',
        waveId: 'wave-ds-1',
        phase: 'working',
        updatedAtMs: now,
      }),
      makeAgent({
        key: 'k-ds-flash',
        origin: 'app_owned',
        owningThreadId: 'th-ds-root',
        parentThreadId: 'th-ds-root',
        childThreadId: 'th-ds-flash',
        subagentId: 'sub-ds-flash',
        providerDriver: 'acp_registry',
        model: 'deepseek-flash',
        nativeSessionId: null,
        title: 'DeepSeek Flash Seat',
        waveId: 'wave-ds-1',
        phase: 'working',
        updatedAtMs: now,
      }),
      // Matching on-disk deepseek-cc-mcp thread should overlay without duplicating
      makeAgent({
        key: 'k-ds-disk-overlay',
        origin: 'root',
        owningThreadId: 'th-ds-mcp',
        providerDriver: 'deepseek',
        model: 'deepseek-v4-pro',
        nativeSessionId: 'dsth_mvt0aaaa_0000000a',
        phase: 'tool_running',
        activeToolName: 'Bash',
        updatedAtMs: now,
      }),
    ], { serverTimeMs: now }), now);

    // Pre-fold canonical ID resolution matches post-fold synthesized IDs (even with private DSH nativeSessionId)
    assert.equal(hobotnicaPush.resolveCanonicalId({ threadId: 'th-ds-root' }), 'deepseek-hbt-th-ds-root');
    assert.equal(hobotnicaPush.resolveCanonicalId({ threadId: 'th-ds-pro', subagentId: 'sub-ds-pro' }), 'deepseek-hbt-th-ds-pro');
    assert.equal(hobotnicaPush.resolveCanonicalId({ threadId: 'th-ds-root', subagentId: 'sub-ds-reasoner' }), 'deepseek-hbt-sub-ds-reasoner');
    assert.equal(hobotnicaPush.resolveCanonicalId({ nativeSessionId: 'dsth_mvt0aaaa_0000000a', provider: 'deepseek' }), 'deepseek-dsth_mvt0aaaa_0000000a');

    // Pre-fold getDetail serves synthetic deepseek-hbt-* payload
    const preFoldDetail = hobotnicaPush.getDetail('deepseek', 'deepseek-hbt-th-ds-root', '/work/hobotnica');
    assert.ok(preFoldDetail);
    assert.equal(preFoldDetail.toolHistory.length, 1);
    assert.equal(preFoldDetail.messages[0].content, 'Coordinating DeepSeek wave.');

    const folded = hobotnicaPush.fold([diskDeepseek], now, { normalizeSession });
    const ids = new Set(folded.map(s => s.sessionId));
    assert.deepEqual(ids, new Set([
      'deepseek-dsth_mvt0aaaa_0000000a',
      'deepseek-hbt-th-ds-root',
      'deepseek-hbt-th-ds-pro',
      'deepseek-hbt-sub-ds-reasoner',
      'deepseek-hbt-k-ds-empty-model',
      'deepseek-hbt-th-ds-flash',
    ]));

    const root = folded.find(s => s.sessionId === 'deepseek-hbt-th-ds-root');
    const pro = folded.find(s => s.sessionId === 'deepseek-hbt-th-ds-pro');
    const reasoner = folded.find(s => s.sessionId === 'deepseek-hbt-sub-ds-reasoner');
    const grandchild = folded.find(s => s.sessionId === 'deepseek-hbt-k-ds-empty-model');
    const flash = folded.find(s => s.sessionId === 'deepseek-hbt-th-ds-flash');
    const overlaidDisk = folded.find(s => s.sessionId === 'deepseek-dsth_mvt0aaaa_0000000a');

    // Model fallback & sprite resolution
    assert.equal(root.provider, 'deepseek');
    assert.equal(root.model, 'deepseek-flash', '"default" model falls back to deepseek-flash');
    assert.equal(root.spriteId, 'agent.deepseek.flash');
    assert.equal(root.cost?.unknownModel, false);
    assert.equal(root.userNamed, true);
    assert.equal(root.teamName, 'Atlas');
    assert.equal(root.mood, 'working');
    assert.equal(root.waveId, 'wave-ds-1');
    assert.equal(root.tokenUsage.input, 900);
    assert.equal(root.tokenUsage.output, 210);
    assert.equal(root.tokenUsage.cacheRead, 400);
    assert.deepEqual(root.workingSet.map(w => [w.path, w.op, w.source]), [['src/bridge.ts', 'write', 'push']]);
    assert.equal(root.hobotnica.pushOnly, true);
    assert.equal(root.hobotnica.subagentId, null);
    assert.equal(root.hobotnica.childThreadId, null);

    assert.equal(pro.model, 'deepseek-v4-pro');
    assert.equal(pro.spriteId, 'agent.deepseek.pro');
    assert.equal(pro.parentSessionId, 'deepseek-hbt-th-ds-root');
    assert.equal(pro.rootSessionId, 'deepseek-hbt-th-ds-root');
    assert.equal(pro.teamName, 'Atlas');
    assert.equal(pro.mood, 'reviewing');

    assert.equal(reasoner.model, 'deepseek-reasoner');
    assert.equal(reasoner.spriteId, 'agent.deepseek.flash');
    assert.equal(reasoner.parentSessionId, 'deepseek-hbt-th-ds-root');
    assert.equal(reasoner.waitReason, 'approval');
    assert.equal(resolveAgentStatus(reasoner, { now }), AgentStatus.WAITING_ON_USER);

    assert.equal(grandchild.model, 'deepseek-flash', 'empty model falls back to deepseek-flash');
    assert.equal(grandchild.spriteId, 'agent.deepseek.flash');
    assert.equal(grandchild.parentSessionId, 'deepseek-hbt-th-ds-pro');
    assert.equal(grandchild.rootSessionId, 'deepseek-hbt-th-ds-root');

    assert.equal(flash.model, 'deepseek-flash');
    assert.equal(flash.spriteId, 'agent.deepseek.flash');
    assert.equal(flash.parentSessionId, 'deepseek-hbt-th-ds-root');

    assert.equal(overlaidDisk.signalSource, 'push');
    assert.equal(overlaidDisk.hobotnica.pushOnly, false);

    // Post-fold resolveCanonicalId & getDetail routing
    assert.equal(hobotnicaPush.resolveCanonicalId({ nativeSessionId: 'dsh-private-root-uuid', provider: 'deepseek' }), 'deepseek-hbt-th-ds-root');
    assert.equal(hobotnicaPush.resolveCanonicalId({ nativeSessionId: 'dsh-private-pro-uuid', provider: 'dsh' }), 'deepseek-hbt-th-ds-pro');

    const rootDetail = getSessionDetailByProvider('deepseek', 'deepseek-hbt-th-ds-root', '/work/hobotnica');
    assert.equal(rootDetail.provider, 'deepseek');
    assert.equal(rootDetail.sessionId, 'deepseek-hbt-th-ds-root');
    assert.equal(rootDetail.toolHistory.length, 1);
    assert.equal(rootDetail.toolHistory[0].tool, 'read_file');
    assert.equal(rootDetail.messages.length, 1);
    assert.equal(rootDetail.messages[0].content, 'Coordinating DeepSeek wave.');
    assert.equal(rootDetail.agentName, 'DeepSeek Lead');
    assert.equal(rootDetail.freshness.state, 'fresh');

    // Synthetic entry without recentTools/recentMessages still gets push-backed detail response
    const proDetail = hobotnicaPush.getDetail('deepseek', 'deepseek-hbt-th-ds-pro');
    assert.ok(proDetail);
    assert.equal(proDetail.provider, 'deepseek');
    assert.equal(proDetail.agentName, 'DeepSeek Pro Seat');
    assert.equal(hobotnicaPush.getDetail('zai', 'deepseek-hbt-th-ds-pro'), null, 'wrong provider rejected');
    assert.equal(hobotnicaPush.getDetail('deepseek', 'deepseek-dsth_mvt0aaaa_0000000a'), null, 'disk-matched deepseek keeps disk detail');
  } finally {
    hobotnicaPush.clear();
  }
});

test('DeepSeek 55-seat cross-provider wave preserves lineage, sprites, TTL drop, and SessionResidency exclusion', () => {
  let clock = 1_750_000_000_000;
  const store = new HobotnicaPushStore({ now: () => clock });
  const residency = new SessionResidency();

  const diskRoot = normalizeSession({
    sessionId: 'antigravity-wave-lead',
    provider: 'antigravity',
    project: '/work/repo',
    model: 'gemini-4-neon',
    lastActivity: clock,
    turnState: 'working',
    freshness: { state: 'fresh', observedAt: clock, ageMs: 0 },
  });

  const models = ['deepseek-flash', 'deepseek-v4-pro', 'deepseek-reasoner', 'default'];
  const expectedSprites = ['agent.deepseek.flash', 'agent.deepseek.pro', 'agent.deepseek.flash', 'agent.deepseek.flash'];
  const seatCount = 55;
  const allAgents = [
    makeAgent({
      key: 'k-lead',
      origin: 'root',
      owningThreadId: 'th-wave-lead',
      providerDriver: 'antigravity',
      nativeSessionId: 'wave-lead',
      waveId: 'wave-55',
      teamName: 'DeepSquad',
      mood: 'working',
      phase: 'awaiting_approval',
      waitAudience: 'operator',
      pendingActions: [{ kind: 'approval', audience: 'operator', summary: 'Lead gate', awaitingSinceMs: clock }],
      updatedAtMs: clock,
    }),
  ];
  for (let i = 0; i < seatCount; i++) {
    allAgents.push(makeAgent({
      key: `k-seat-${i}`,
      origin: 'app_owned',
      owningThreadId: 'th-wave-lead',
      parentThreadId: 'th-wave-lead',
      childThreadId: `th-ds-seat-${i}`,
      subagentId: `sub-ds-seat-${i}`,
      providerDriver: i % 2 === 0 ? 'deepseek' : 'acpRegistry',
      providerInstanceId: i % 2 === 0 ? 'deepseek' : 'deepseek_work',
      model: models[i % models.length],
      nativeSessionId: `dsh-seat-${i}`,
      title: `Seat ${i}`,
      teamName: 'DeepSquad',
      mood: 'reviewing',
      waveId: 'wave-55',
      phase: 'tool_running',
      activeToolName: 'grep',
      tokenUsage: { inputTokens: 100 + i, outputTokens: 20 + i },
      workingSet: [{ path: `src/file-${i}.js`, op: 'read', at: clock }],
      updatedAtMs: clock,
    }));
  }

  // Push across 2 snapshot chunks
  const mid = Math.floor(allAgents.length / 2);
  store.ingest(makeSnapshot(allAgents.slice(0, mid), {
    snapshotId: 'snap-55', chunkIndex: 0, totalChunks: 2, serverTimeMs: clock,
  }), clock);
  store.ingest(makeSnapshot(allAgents.slice(mid), {
    snapshotId: 'snap-55', chunkIndex: 1, totalChunks: 2, serverTimeMs: clock,
  }), clock);

  const folded = store.fold([diskRoot], clock, { normalizeSession });
  assert.equal(folded.length, 1 + seatCount, 'all 55 DeepSeek seats + root present');

  const dsSeats = folded.filter(s => s.sessionId.startsWith('deepseek-hbt-'));
  assert.equal(dsSeats.length, seatCount);
  assert.equal(new Set(dsSeats.map(s => s.sessionId)).size, seatCount, 'all 55 seat IDs distinct');
  for (let i = 0; i < seatCount; i++) {
    const seat = folded.find(s => s.sessionId === `deepseek-hbt-th-ds-seat-${i}`);
    assert.ok(seat, `seat ${i} present`);
    assert.equal(seat.parentSessionId, 'antigravity-wave-lead');
    assert.equal(seat.rootSessionId, 'antigravity-wave-lead');
    assert.equal(seat.waveId, 'wave-55');
    assert.equal(seat.teamName, 'DeepSquad');
    assert.equal(seat.mood, 'reviewing');
    assert.equal(seat.spriteId, expectedSprites[i % expectedSprites.length]);
    assert.equal(seat.hobotnica.pushOnly, true);
  }

  // SessionResidency admits only the overlaid disk-backed root, never the 55 deepseek-hbt-* seats
  residency.merge(folded, clock);
  assert.equal(residency.size, 1);
  assert.equal(residency._residents.has('antigravity-wave-lead'), true);
  assert.equal(residency._residents.has('deepseek-hbt-th-ds-seat-0'), false);

  // At 31s: push-only DeepSeek seats turn stale
  clock += PUSH_STALE_TTL_MS + 1000;
  const staleFold = store.fold([diskRoot], clock, { normalizeSession });
  assert.equal(staleFold.find(s => s.sessionId === 'deepseek-hbt-th-ds-seat-0')?.freshness.state, 'stale');

  // At 61s: all push-only DeepSeek seats drop cleanly and are not resurrected by residency
  clock += PUSH_DROP_TTL_MS - PUSH_STALE_TTL_MS;
  const droppedFold = store.fold([], clock, { normalizeSession });
  const droppedMerged = residency.merge(droppedFold, clock);
  assert.equal(droppedMerged.some(s => s.sessionId.startsWith('deepseek-hbt-')), false);
  assert.equal(droppedMerged.some(s => s.sessionId === 'antigravity-wave-lead'), true);
});

test('two-delta supersedes handoff resolves deepseek-hbt-* via tombstones even with private DSH nativeSessionId', () => {
  let clock = 1_750_000_000_000;
  const store = new HobotnicaPushStore({ now: () => clock });

  store.ingest({
    protocol: 'hobotnica-telemetry.v1',
    type: 'delta',
    instanceId: 'inst-dev',
    bootId: 'boot-1',
    seq: 1,
    mode: 'dev',
    serverTimeMs: clock,
    upserts: [
      makeAgent({
        key: 'old-ds-key',
        owningThreadId: 'th-ds-old',
        providerDriver: 'deepseek',
        model: 'default',
        nativeSessionId: 'dsh-private-old',
        updatedAtMs: clock,
      }),
    ],
  }, clock);
  store.ingest({
    protocol: 'hobotnica-telemetry.v1',
    type: 'delta',
    instanceId: 'inst-dev',
    bootId: 'boot-1',
    seq: 2,
    mode: 'dev',
    serverTimeMs: clock + 500,
    removes: ['old-ds-key'],
  }, clock + 500);
  store.ingest({
    protocol: 'hobotnica-telemetry.v1',
    type: 'delta',
    instanceId: 'inst-dev',
    bootId: 'boot-1',
    seq: 3,
    mode: 'dev',
    serverTimeMs: clock + 1000,
    upserts: [
      makeAgent({
        key: 'new-ds-key',
        owningThreadId: 'th-ds-new',
        supersedes: 'old-ds-key',
        providerDriver: 'deepseek',
        model: 'deepseek-v4-pro',
        nativeSessionId: 'dsh-private-new',
        updatedAtMs: clock + 1000,
      }),
    ],
  }, clock + 1000);

  const folded = store.fold([], clock + 1000, { normalizeSession });
  const successor = folded.find(s => s.sessionId === 'deepseek-hbt-th-ds-new');
  assert.ok(successor);
  assert.equal(successor.supersedes, 'deepseek-hbt-th-ds-old');
  assert.equal(successor.spriteId, 'agent.deepseek.pro');
});

test('128-seat DeepSeek wave preserves supersedes tombstones across delta and snapshot handoffs and keeps ds_* job IDs synthetic', () => {
  let clock = 1_750_000_000_000;
  const store = new HobotnicaPushStore({ now: () => clock });
  const seatCount = 128;

  // Build a 128-seat wave where seat-0 uses a `ds_*` job-like native ID and
  // seat-1 uses mixed-case `DEEPSEEK-dsth_*` (neither is a valid lowercase `deepseek-dsth_*` disk thread).
  const initialSeats = [];
  for (let i = 0; i < seatCount; i++) {
    initialSeats.push(makeAgent({
      key: `k-big-${i}`,
      origin: 'app_owned',
      owningThreadId: 'th-big-root',
      parentThreadId: 'th-big-root',
      childThreadId: `th-big-seat-${i}`,
      subagentId: `sub-big-seat-${i}`,
      providerDriver: 'deepseek',
      model: 'deepseek-flash',
      nativeSessionId: i === 0 ? 'ds_job_00000001' : (i === 1 ? 'DEEPSEEK-dsth_upper' : `dsh-big-${i}`),
      waveId: 'wave-128',
      updatedAtMs: clock,
    }));
  }

  store.ingest(makeSnapshot(initialSeats, { seq: 1, serverTimeMs: clock }), clock);
  // Pre-fold canonical ID for `ds_*` job ID and uppercase `DEEPSEEK-dsth_*` must match synthetic fold ID
  assert.equal(store.resolveCanonicalId({ threadId: 'th-big-seat-0', subagentId: 'sub-big-seat-0' }), 'deepseek-hbt-th-big-seat-0');
  assert.equal(store.resolveCanonicalId({ threadId: 'th-big-seat-1', subagentId: 'sub-big-seat-1' }), 'deepseek-hbt-th-big-seat-1');

  const firstFold = store.fold([], clock, { normalizeSession });
  assert.equal(firstFold.length, seatCount);

  // Two-delta remove + successor upsert with 127 other live seats still active
  clock += 1000;
  store.ingest({
    protocol: 'hobotnica-telemetry.v1',
    type: 'delta',
    instanceId: 'inst-dev',
    bootId: 'boot-1',
    seq: 2,
    mode: 'dev',
    serverTimeMs: clock,
    removes: ['k-big-0'],
  }, clock);
  clock += 500;
  store.ingest({
    protocol: 'hobotnica-telemetry.v1',
    type: 'delta',
    instanceId: 'inst-dev',
    bootId: 'boot-1',
    seq: 3,
    mode: 'dev',
    serverTimeMs: clock,
    upserts: [
      makeAgent({
        key: 'k-big-0-v2',
        origin: 'app_owned',
        owningThreadId: 'th-big-root',
        parentThreadId: 'th-big-root',
        childThreadId: 'th-big-seat-0-v2',
        subagentId: 'sub-big-seat-0-v2',
        supersedes: 'k-big-0',
        providerDriver: 'deepseek',
        model: 'deepseek-v4-pro',
        nativeSessionId: 'dsh-big-0-v2',
        waveId: 'wave-128',
        updatedAtMs: clock,
      }),
    ],
  }, clock);

  const afterDelta = store.fold([], clock, { normalizeSession });
  const deltaSuccessor = afterDelta.find(s => s.sessionId === 'deepseek-hbt-th-big-seat-0-v2');
  assert.ok(deltaSuccessor);
  assert.equal(deltaSuccessor.supersedes, 'deepseek-hbt-th-big-seat-0', '128 live seats must not evict removal tombstone');

  // Snapshot handoff dropping k-big-1 and introducing k-big-1-v2 with supersedes
  clock += 1000;
  const nextSnapshotSeats = initialSeats
    .filter(a => a.key !== 'k-big-0' && a.key !== 'k-big-1')
    .map(a => ({ ...a, updatedAtMs: clock }));
  nextSnapshotSeats.push(
    makeAgent({
      key: 'k-big-0-v2',
      origin: 'app_owned',
      owningThreadId: 'th-big-root',
      parentThreadId: 'th-big-root',
      childThreadId: 'th-big-seat-0-v2',
      subagentId: 'sub-big-seat-0-v2',
      providerDriver: 'deepseek',
      model: 'deepseek-v4-pro',
      nativeSessionId: 'dsh-big-0-v2',
      waveId: 'wave-128',
      updatedAtMs: clock,
    }),
    makeAgent({
      key: 'k-big-1-v2',
      origin: 'app_owned',
      owningThreadId: 'th-big-root',
      parentThreadId: 'th-big-root',
      childThreadId: 'th-big-seat-1-v2',
      subagentId: 'sub-big-seat-1-v2',
      supersedes: 'k-big-1',
      providerDriver: 'deepseek',
      model: 'deepseek-reasoner',
      nativeSessionId: 'dsh-big-1-v2',
      waveId: 'wave-128',
      updatedAtMs: clock,
    }),
  );
  store.ingest(makeSnapshot(nextSnapshotSeats, { seq: 4, snapshotId: 'snap-128-v2', serverTimeMs: clock }), clock);
  const afterSnapshot = store.fold([], clock, { normalizeSession });
  const snapSuccessor = afterSnapshot.find(s => s.sessionId === 'deepseek-hbt-th-big-seat-1-v2');
  assert.ok(snapSuccessor);
  assert.equal(snapSuccessor.supersedes, 'deepseek-hbt-th-big-seat-1', 'snapshot replacement preserves tombstone in 128-seat wave');
});

test('stale push activity can enrich a newer approval or transcript question without dismissing it', () => {
  const now = 1_750_000_000_000;
  for (const source of ['hook', 'transcript']) {
    const store = new HobotnicaPushStore({ now: () => now });
    const wait = normalizeSession({
      sessionId: 'lead', provider: 'claude', turnState: 'tool_pending', signalSource: source,
      waitReason: source === 'hook' ? 'approval' : 'question', pendingTool: 'Bash',
      pendingSince: now - 100, awaitingSince: now - 100, lastActivity: now - 100, promptDetail: 'npm test',
    });
    const frame = makeAgent({ nativeSessionId: 'lead', lastTurnActivityAtMs: now - 500, teamName: 'Crew' });
    store.ingest(makeSnapshot([frame]));
    const [held] = store.fold([wait], now, { normalizeSession });
    for (const field of ['signalSource', 'waitReason', 'pendingTool', 'awaitingSince', 'promptDetail', 'lastActivity']) {
      assert.equal(held[field], wait[field], field);
    }
    assert.equal(held.teamName, 'Crew');
    store.ingest(makeSnapshot([{ ...frame, lastTurnActivityAtMs: now }], { seq: 2 }));
    const [resolved] = store.fold([held], now, { normalizeSession });
    assert.equal(resolved.turnState, 'working');
    assert.equal(resolved.waitReason, null);
    assert.equal(Object.hasOwn(resolved, 'promptDetail'), false);
  }
});

test('repeated folds, duplicate instances and a disk handoff keep one canonical villager and detail', () => {
  const now = 1_750_000_000_000;
  const store = new HobotnicaPushStore({ now: () => now });
  const root = makeAgent({ provider: 'zai', nativeSessionId: 'disk', title: 'New', recentMessages: [{ role: 'assistant', content: 'New' }] });
  store.ingest(makeSnapshot([root], { instanceId: 'new' }));
  store.ingest(makeSnapshot([{ ...root, title: 'Old', updatedAtMs: now - 500, nativeSessionId: null }], { instanceId: 'old' }));
  const fold = rows => store.fold(rows, now, { normalizeSession });
  const first = fold([]);
  assert.equal(first.length, 1);
  assert.equal(first[0].agentName, 'New');
  assert.equal(store.getDetail('zai', first[0].sessionId).messages[0].content, 'New');
  assert.deepEqual(fold(first), first);
  const disk = normalizeSession({ provider: 'zai', sessionId: 'zai-disk' });
  const transitioned = fold([...first, disk]);
  assert.deepEqual(transitioned.map(s => s.sessionId), ['zai-disk']);
  assert.equal(store.resolveCanonicalId({ threadId: 'th-1' }), 'zai-disk');
  assert.equal(transitioned[0].hobotnica.pushOnly, false);
  assert.equal(store.getDetail('zai', 'zai-disk'), null);
});

test('completed synthetic leads stay your move while the instance remains present', () => {
  const now = 1_750_000_000_000;
  const store = new HobotnicaPushStore({ now: () => now });
  const { isYourMove } = require('../../claudeville/src/domain/services/SignalLedger.js');
  store.ingest(makeSnapshot(['zai', 'deepseek'].map(provider => makeAgent({
    provider, key: provider, phase: 'completed', completedAtMs: now - 190_000, updatedAtMs: now - 190_000,
  }))));
  const rows = store.fold([], now, { normalizeSession });
  assert.equal(rows.length, 2);
  for (const row of rows) assert.ok(isYourMove({ ...row, status: resolveAgentStatus(row) }));
  assert.deepEqual(store.fold(rows, now + PUSH_DROP_TTL_MS, { normalizeSession }), []);
});

test('a fresh read never borrows an older write operation from push or disk', () => {
  const now = 1_750_000_000_000;
  const store = new HobotnicaPushStore({ now: () => now });
  const disk = normalizeSession({ sessionId: 'lead', provider: 'claude', workingSet: [
    { path: 'a.js', op: 'write', at: now - 5000, source: 'transcript' },
    { path: 'b.js', op: 'read', at: now, source: 'transcript' },
  ] });
  store.ingest(makeSnapshot([makeAgent({ nativeSessionId: 'lead', workingSet: [
    { path: 'a.js', op: 'read', at: now - 10 },
    { path: 'b.js', op: 'write', at: now - 5000 },
    { path: 'c.js', op: 'read', at: now - 20 },
    { path: 'c.js', op: 'write', at: now - 5000 },
  ] })]));
  assert.deepEqual(store.fold([disk], now)[0].workingSet, [
    { path: 'b.js', op: 'read', at: now, source: 'transcript' },
    { path: 'a.js', op: 'read', at: now - 10, source: 'push' },
    { path: 'c.js', op: 'read', at: now - 20, source: 'push' },
  ]);
});

function foldLead(now, session, frame) {
  const store = new HobotnicaPushStore({ now: () => now });
  const disk = normalizeSession({ provider: 'claude', sessionId: 'lead', ...session });
  store.ingest(makeSnapshot([makeAgent({ nativeSessionId: 'lead', ...frame })]));
  return store.fold([disk], now, { normalizeSession })[0];
}

test('explicit operator and parent routing supersedes a more recent hook', () => {
  const now = 1_750_000_000_000;
  const hook = { signalSource: 'hook', turnState: 'tool_pending', waitReason: 'approval',
    pendingTool: 'Bash', promptDetail: 'old command', awaitingSince: now, pendingSince: now };
  const parent = foldLead(now, hook, { waitAudience: 'parent', phase: 'unknown', turnState: 'unknown' });
  assert.equal(parent.waitReason, null);
  assert.equal(parent.turnState, 'working');
  for (const audience of ['operator', 'parent']) {
    const result = foldLead(now, hook, { phase: 'awaiting_approval', pendingActions: [
      { audience, kind: 'question', summary: 'New question?', awaitingSinceMs: now - 500 },
    ] });
    assert.equal(result.signalSource, 'push');
    assert.equal(result.waitAudience, audience);
    assert.equal(result.waitReason, audience === 'operator' ? 'question' : null);
    assert.equal(result.promptDetail, audience === 'operator' ? 'New question?' : undefined);
    assert.equal(resolveAgentStatus(result, { now }) === AgentStatus.WAITING_ON_USER, audience === 'operator');
  }
});

test('heartbeat and previous-turn completion timestamps cannot resolve protected waits', () => {
  const now = 1_750_000_000_000;
  const wait = { signalSource: 'hook', turnState: 'tool_pending', waitReason: 'approval', pendingSince: now - 100 };
  for (const frame of [
    { phase: 'thinking', completedAtMs: now },
    { phase: 'tool_running', completedAtMs: now },
    { phase: 'completed' }, { phase: 'failed' }, { phase: 'stopped' },
  ]) {
    const result = foldLead(now, wait, frame);
    assert.equal(result.waitReason, 'approval', frame.phase);
    assert.equal(result.signalSource, 'hook');
  }
  const resolved = foldLead(now, wait, { phase: 'completed', completedAtMs: now });
  assert.equal(resolved.turnState, 'awaiting_input');
  assert.equal(resolved.waitReason, null);
  const question = { ...wait, signalSource: 'transcript', openQuestion: { since: now - 200 } };
  const active = foldLead(now, question, { phase: 'tool_running', lastTurnActivityAtMs: now });
  assert.equal(active.awaitingSince, question.openQuestion.since);
  assert.equal(active.waitReason, null);
  assert.equal(foldLead(now, question, { waitAudience: 'operator' }).signalSource, 'transcript');
});

test('push completion preserves disk errors including HTTP 429 until work resumes or a new turn starts', () => {
  const now = 1_750_000_000_000;
  const apiError = { kind: 'http', status: 429, at: now - 500 };
  const disk = { turnState: 'awaiting_input', apiError, awaitingSince: apiError.at };
  for (const phase of ['completed', 'failed', 'idle']) {
    const result = foldLead(now, disk, { phase, completedAtMs: now });
    assert.deepEqual(result.apiError, apiError);
    assert.equal(resolveAgentStatus(result, { now }), AgentStatus.RATE_LIMITED);
  }
  assert.deepEqual(foldLead(now, disk, { phase: 'tool_running', lastTurnActivityAtMs: now }).apiError, apiError);
  assert.equal(foldLead(now, disk, { phase: 'working', lastTurnActivityAtMs: now }).apiError, null);
  assert.equal(foldLead(now, disk, { phase: 'completed', startedAtMs: now - 100, completedAtMs: now }).apiError, null);
});

test('a single freshest frame wins across instances and aliases of a native disk row', () => {
  const now = 1_750_000_000_000;
  const disk = normalizeSession({ provider: 'claude', sessionId: 'lead', agentId: 'alias' });
  const current = makeAgent({ nativeSessionId: 'lead', owningThreadId: 'new', teamName: 'New', phase: 'working' });
  const old = makeAgent({ nativeSessionId: 'alias', owningThreadId: 'old', teamName: 'Old',
    phase: 'failed', updatedAtMs: now - 100, completedAtMs: now - 100 });
  for (const order of [[current, old], [old, current]]) {
    const store = new HobotnicaPushStore({ now: () => now });
    for (const frame of order) store.ingest(makeSnapshot([frame], { instanceId: frame.owningThreadId }));
    const rows = store.fold([disk], now, { normalizeSession });
    assert.equal(rows.length, 1);
    assert.equal(rows[0].teamName, 'New');
    assert.equal(rows[0].turnState, 'working');
    assert.equal(rows[0].apiError, null);
    assert.equal(store.resolveCanonicalEntry({ threadId: 'old' }).entry.instanceId, 'new');
  }
});

test('competing native matches of one synthetic thread use its freshest disk identity', () => {
  const now = 1_750_000_000_000;
  const store = new HobotnicaPushStore({ now: () => now });
  const rows = ['new', 'old'].map(id => normalizeSession({ provider: 'zai', sessionId: 'zai-' + id }));
  for (const id of ['new', 'old']) {
    const frame = makeAgent({ provider: 'zai', nativeSessionId: id, updatedAtMs: id === 'new' ? now : now - 500 });
    store.ingest(makeSnapshot([frame], { instanceId: id }));
  }
  const folded = store.fold(rows, now, { normalizeSession });
  assert.equal(folded.length, 2);
  assert.equal(folded.find(row => row.signalSource === 'push').sessionId, 'zai-new');
  assert.equal(store.resolveCanonicalId({ threadId: 'th-1' }), 'zai-new');
});

test('W2A-04-05: pre-sanitized admission handles null agents, admits operator pendingActions wait at cap, and rejects parent wait', () => {
  const now = 1_760_000_000_000;
  const store = new HobotnicaPushStore({ now: () => now });
  // Fill all 8 instance slots with live operator waits so only another live wait can evict
  for (let i = 0; i < 8; i++) {
    store.ingest(makeSnapshot([makeAgent({
      key: `k-${i}`,
      owningThreadId: `th-${i}`,
      provider: 'zai',
      pendingActions: [{ kind: 'approval', audience: 'operator', summary: `Existing wait ${i}` }],
    })], {
      instanceId: `inst-${i}`,
      bootId: `boot-${i}`,
      sentAtMs: now + i,
    }));
  }
  assert.equal(store.instanceCount, 8);

  // Null element in agents must not crash admission check; parent-audience wait is declined at cap
  const parentRes = store.ingest(makeSnapshot([
    null,
    makeAgent({
      key: 'k-parent',
      owningThreadId: 'th-parent',
      provider: 'zai',
      pendingActions: [{ kind: 'question', audience: 'parent', summary: 'Ask parent' }],
    }),
  ], { instanceId: 'inst-parent', bootId: 'boot-parent', sentAtMs: now + 100 }));
  assert.equal(parentRes.committed, false);
  assert.equal(store.instanceCount, 8);

  // Operator pendingActions wait IS recognized as live wait after sanitization and admitted at cap
  const opRes = store.ingest(makeSnapshot([
    null,
    makeAgent({
      key: 'k-op',
      owningThreadId: 'th-op',
      provider: 'zai',
      pendingActions: [{ kind: 'approval', audience: 'operator', summary: 'Approve push' }],
    }),
  ], { instanceId: 'inst-op', bootId: 'boot-op', sentAtMs: now + 200 }));
  assert.equal(opRes.committed, true);
  assert.equal(store.instanceCount, 8);
  assert.ok(store.fold([], now + 200, { normalizeSession }).some(s => s.sessionId === 'zai-hbt-th-op'));
});

test('W2A-04-05: chunked snapshots require snapshotId, key reuse clears stale detail & lookup indexes, and detail freshness tracks lastSeenAt', (t) => {
  let now = 1_760_000_000_000;
  const store = new HobotnicaPushStore({ now: () => now });

  // Missing snapshotId with totalChunks > 1 throws INVALID_SNAPSHOT_CHUNK
  assert.throws(
    () => store.ingest(makeSnapshot([makeAgent()], { totalChunks: 2, chunkIndex: 0, snapshotId: '' })),
    err => err?.code === 'INVALID_SNAPSHOT_CHUNK',
  );

  // Upsert key with detail, fold, then reuse same key for a new thread without detail
  store.ingest(makeSnapshot([makeAgent({
    key: 'slot-1',
    owningThreadId: 'th-old',
    provider: 'zai',
    nativeSessionId: 'old-native',
    recentMessages: [{ role: 'assistant', content: 'Old secret thread history' }],
  })], { instanceId: 'inst-1', bootId: 'boot-1', sentAtMs: now }));
  store.fold([], now, { normalizeSession });
  assert.equal(store.getDetail('zai', 'zai-hbt-th-old').messages[0].content, 'Old secret thread history');

  // Delta replaces key `slot-1` with new thread omitting detail
  store.ingest({
    protocol: 'hobotnica-telemetry.v1',
    type: 'delta',
    instanceId: 'inst-1',
    bootId: 'boot-1',
    sentAtMs: now + 100,
    upserts: [makeAgent({
      key: 'slot-1',
      owningThreadId: 'th-new',
      provider: 'zai',
      nativeSessionId: 'new-native',
    })],
  });

  // Old thread lookup invalidated immediately before next fold, and detail was cleared
  assert.equal(store.resolveCanonicalEntry({ threadId: 'th-old' }), null);
  assert.equal(store.getDetail('zai', 'zai-hbt-th-old'), null);
  assert.deepEqual(store.getDetail('zai', 'zai-hbt-th-new').messages, []);

  // resolveCanonicalEntry normalizes provider aliases
  const byAlias = store.resolveCanonicalEntry({ nativeSessionId: 'new-native', provider: 'glm' });
  assert.equal(byAlias?.canonicalId, 'zai-new-native');
  assert.equal(byAlias?.entry?.owningThreadId, 'th-new');

  // resolveCanonicalId preserves DeepSeek dsth_ rule
  assert.equal(store.resolveCanonicalId({ provider: 'deepseek', nativeSessionId: 'dsth_valid_1' }), 'deepseek-dsth_valid_1');
  assert.equal(store.resolveCanonicalId({ provider: 'deepseek', nativeSessionId: 'dsh-private-1' }), 'dsh-private-1');

  // getSessionDetailByProvider computes true stale freshness past 30s from observedAt
  hobotnicaPush.clear();
  const prevNow = Date.now;
  let wall = 1_760_000_000_000;
  t.mock.method(Date, 'now', () => wall);
  t.after(() => {
    hobotnicaPush.clear();
    assert.equal(typeof prevNow, 'function');
  });
  hobotnicaPush.ingest(makeSnapshot([makeAgent({
    key: 'fresh-check',
    owningThreadId: 'th-stale-detail',
    provider: 'zai',
    recentMessages: [{ role: 'assistant', content: 'Detail payload' }],
  })], { instanceId: 'inst-stale', bootId: 'b1', sentAtMs: wall }));
  hobotnicaPush.fold([], wall, { normalizeSession });
  const fresh = getSessionDetailByProvider('zai', 'zai-hbt-th-stale-detail', '');
  assert.equal(fresh.freshness.state, 'fresh');
  assert.equal(fresh.freshness.ageMs, 0);
  assert.equal(fresh.observedAt, undefined, 'internal observedAt not leaked at top level');

  wall += PUSH_STALE_TTL_MS + 1000;
  const stale = getSessionDetailByProvider('zai', 'zai-hbt-th-stale-detail', '');
  assert.equal(stale.freshness.state, 'stale');
  assert.equal(stale.freshness.ageMs, PUSH_STALE_TTL_MS + 1000);
});

test('boot delta reusing a slot never exposes the new thread through old fold indexes', () => {
  const store = new HobotnicaPushStore({ now: () => 1_750_000_000_000 });
  const agent = thread => makeAgent({
    key: 'slot', provider: 'zai', owningThreadId: thread, nativeSessionId: thread + '-native',
    recentMessages: [{ role: 'assistant', content: thread }],
  });
  store.ingest(makeSnapshot([agent('old')]));
  const [before] = store.fold([]);
  assert.equal(store.getDetail('zai', before.sessionId).messages[0].content, 'old');
  store.ingest(makeSnapshot([], { type: 'delta', bootId: 'boot-2', upserts: [agent('new')] }));
  assert.equal(store.getDetail('zai', before.sessionId), null);
  assert.equal(store.resolveCanonicalEntry({ threadId: 'old' }), null);
  assert.equal(store.resolveCanonicalEntry({ provider: 'zai', nativeSessionId: 'old-native' }), null);
  assert.equal(store.getDetail('zai', 'zai-hbt-new').messages[0].content, 'new');
});

test('eviction and partial expiry retire only the affected instance aliases before the next fold', () => {
  let now = 1_750_000_000_000;
  const store = new HobotnicaPushStore({ now: () => now });
  const add = id => {
    const agent = makeAgent({ key: id, provider: 'zai', owningThreadId: id, nativeSessionId: id + '-native' });
    store.ingest(makeSnapshot([agent], { instanceId: id }));
    now++;
  };
  for (let i = 0; i < 8; i++) add('inst-' + i);
  store.fold([]);
  const resolve = threadId => store.resolveCanonicalEntry({ threadId });
  assert.ok(resolve('inst-0')?.entry);
  add('inst-8');
  assert.equal(resolve('inst-0'), null);
  assert.ok(resolve('inst-1')?.entry);
  now = 1_750_000_000_001 + PUSH_DROP_TTL_MS;
  assert.equal(store.prune(), true);
  assert.equal(resolve('inst-1'), null);
  assert.equal(store.resolveCanonicalEntry({ provider: 'zai', nativeSessionId: 'inst-1-native' }), null);
  assert.ok(resolve('inst-2')?.entry);
});

test('native ID prefixing accepts only registered providers', () => {
  const { prefixSessionId } = require('../../claudeville/adapters/lib/providerIdentity.js');
  for (const name of ['constructor', 'toString', '__proto__']) assert.equal(prefixSessionId(name, 'id'), null);
});
