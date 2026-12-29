import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { createRequire } from 'node:module';
import { makeTempDir } from './support/tmp.mjs';

const require = createRequire(import.meta.url);
const claudeProjection = require('../../claudeville/adapters/lib/claudeProjection.js');
const claudeTurnCrew = require('../../claudeville/adapters/lib/claudeTurnCrew.js');
const claudeRegistry = require('../../claudeville/adapters/lib/claudeRegistry.js');

test('claudeProjection: tail projector isolates stats and bounds oversized strings', () => {
  const stats = { records: 0, stringsTruncated: 0, bytesDropped: 0 };
  const { projectClaudeTailEntry, projectHistoryEntry } = claudeProjection.createTailProjector(stats);
  const projected = projectClaudeTailEntry({
    type: 'assistant',
    timestamp: '2026-09-01T10:00:00.000Z',
    message: {
      role: 'assistant',
      model: 'claude-sonnet-4-5',
      content: [
        { type: 'text', text: 'a '.repeat(1500) },
        { type: 'tool_use', id: 'tu_1', name: 'Read', input: { file_path: '/tmp/foo.js', extra: 'dropped' } },
      ],
    },
  });
  assert.equal(stats.records, 1);
  assert.ok(stats.stringsTruncated > 0);
  assert.ok(stats.bytesDropped > 0);
  assert.equal(projected.message.content[0].text.endsWith('…'), true);
  assert.deepEqual(projected.message.content[1].input, { file_path: '/tmp/foo.js' });

  const history = projectHistoryEntry({ sessionId: 's1', project: '/work/app', display: 'x'.repeat(150), timestamp: 123 });
  assert.equal(history.display.length, 100);
  assert.equal(history.sessionId, 's1');
});

test('claudeProjection: folds usage deduplication, Haiku 5.5 100K 5x multiplier, and public projection', () => {
  const aggregate = {
    usage: claudeProjection.emptyTokenUsage(),
    usageById: new Map(),
    projection: claudeProjection.createTranscriptProjection(),
  };
  const msg1 = {
    id: 'msg_1',
    role: 'assistant',
    model: 'claude-haiku-5-5',
    usage: { input_tokens: 120_000, output_tokens: 500 },
    content: [{ type: 'tool_use', id: 'tu_1', name: 'Edit', input: { file_path: '/work/app/index.js' } }],
  };
  const entry = { type: 'assistant', timestamp: '2026-09-01T10:00:00.000Z', effort: 'high', message: msg1 };
  claudeProjection.addTranscriptProjectionEntry(aggregate.projection, entry, msg1, false);
  claudeProjection.foldTranscriptUsage(aggregate, entry, msg1);
  // Interleaved duplicate of msg_1 replaces rather than doubles.
  claudeProjection.foldTranscriptUsage(aggregate, entry, msg1);
  assert.equal(aggregate.usage.turnCount, 1);
  assert.equal(aggregate.usage.totalInput, 120_000);
  assert.equal(aggregate.usage.availability, 'observed');

  const pub = claudeProjection.buildPublicTranscriptProjection(aggregate.projection, {
    projectPath: '/work/app',
    provider: 'claude',
    usageAvailability: aggregate.usage.availability,
    contextWindowMax: 200_000,
    home: '/home/tester',
  });
  assert.equal(pub.reasoningEffort, 'high');
  assert.equal(pub.workingSet.length, 1);
  assert.ok(pub.estimatedCost > 0);
  assert.equal('_ownUsd' in pub, false);
});

test('claudeTurnCrew: folds turn state, registry overlay, background work, and cycle-safe subagent lineage', () => {
  const activity = {};
  const t0 = Date.parse('2026-09-01T10:00:00.000Z');
  const userEntry = { type: 'user', timestamp: new Date(t0).toISOString(), message: { role: 'user', content: 'Run check' } };
  claudeTurnCrew.foldClaudeActivity(activity, userEntry, userEntry.message);
  const assistantEntry = {
    type: 'assistant',
    timestamp: new Date(t0 + 1000).toISOString(),
    message: {
      id: 'm1',
      role: 'assistant',
      model: 'claude-sonnet-4-5',
      content: [{ type: 'tool_use', id: 'call_1', name: 'AskUserQuestion', input: { question: 'Proceed?' } }],
    },
  };
  claudeTurnCrew.foldClaudeActivity(activity, assistantEntry, assistantEntry.message);
  const state = claudeTurnCrew.deriveClaudeTurnState(activity.main);
  assert.equal(state.turnState, 'tool_pending');
  assert.equal(state.pendingTool, 'AskUserQuestion');

  const ended = claudeTurnCrew.applyRegistryToTurnState(activity.main, state, {
    endedAt: t0 + 5000,
    endEvidenceAt: t0 + 5000,
    hobotnica: false,
    t3: false,
  });
  assert.equal(ended.signalSource, 'registry');
  assert.equal(ended.sessionEndedAt, t0 + 5000);

  const stops = new Map();
  let bg = claudeTurnCrew.foldBackgroundWork([], {
    type: 'user',
    timestamp: new Date(t0 + 2000).toISOString(),
    toolUseResult: { isAsync: true, agentId: 'a1' },
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu_launch', content: 'started' }] },
  }, stops);
  assert.equal(bg.length, 1);
  assert.equal(bg[0].agentId, 'a1');

  const crew = claudeTurnCrew.summarizeCrew(bg, {
    activeThresholdMs: 60_000,
    now: t0 + 3000,
    readWorkflowRun: () => null,
    isMemberWorking: id => id === 'a1',
  });
  assert.equal(crew.backgroundPending.count, 1);
  assert.deepEqual(crew.backgroundPending.kinds, ['agent']);

  // Cycle prevention in subagent parent resolution.
  const names = new Set(['agent-a.jsonl', 'agent-b.jsonl']);
  const parents = new Map([['a', 'b']]);
  assert.equal(claudeTurnCrew.resolveSubAgentParentId({ parentAgentId: 'a' }, 'b', names, parents), null);
  assert.equal(claudeTurnCrew.resolveSubAgentParentId({ parentAgentId: 'a' }, 'a', names, parents), null);
});

test('claudeRegistry: reads PID registry, teams store, tasks store, and lazy project map resolution', () => {
  const root = makeTempDir('claudeville-claude-registry-');
  try {
    const sessionsDir = path.join(root, 'sessions');
    const teamsDir = path.join(root, 'teams');
    const tasksDir = path.join(root, 'tasks');
    fs.mkdirSync(sessionsDir, { recursive: true });
    fs.mkdirSync(path.join(teamsDir, 'alpha', 'inboxes'), { recursive: true });
    fs.mkdirSync(path.join(tasksDir, 'sess-1'), { recursive: true });

    const now = Date.now();
    fs.writeFileSync(path.join(sessionsDir, '4242.json'), JSON.stringify({
      sessionId: 'sess-1',
      name: 'scout',
      nameSource: 'user',
      pid: 4242,
      procStart: '99999',
      startedAt: now - 10_000,
      status: 'busy',
      statusUpdatedAt: now - 1000,
    }));
    fs.writeFileSync(path.join(teamsDir, 'alpha', 'config.json'), JSON.stringify({
      leadSessionId: 'sess-1',
      leadProcess: { pid: 4242, procStart: '99999' },
    }));
    fs.writeFileSync(path.join(teamsDir, 'alpha', 'inboxes', 'scout.json'), '[]');
    fs.writeFileSync(path.join(tasksDir, 'sess-1', '1.json'), JSON.stringify({
      id: '1',
      subject: 'Audit /secret/path/file.js',
      status: 'completed',
    }));

    const { files, byId } = claudeRegistry.readSessionRegistry(
      sessionsDir, new Map(), new Map(), pid => (pid === 4242 ? { start: '99999' } : { dead: true }), now, now - 60_000,
    );
    assert.equal(files.size, 1);
    assert.equal(byId.get('sess-1')?.status, 'busy');
    assert.equal(claudeRegistry.registryKeepsSession(byId.get('sess-1'), now - 60_000), true);
    assert.equal(claudeRegistry.crewProcessFloor(byId, 'sess-1'), now - 10_000);

    const teamsStore = claudeRegistry.createClaudeTeamsStore({ teamsDir });
    const members = teamsStore.readTeamMembership();
    assert.equal(members.get('scout'), 'alpha');
    assert.equal(teamsStore.getLeads().get('4242:99999'), 'sess-1');
    assert.equal(teamsStore.getTeams().length, 1);
    teamsStore.clear();
    assert.equal(teamsStore.getLeads().size, 0);

    const tasksStore = claudeRegistry.createClaudeTasksStore({ tasksDir });
    const groups = tasksStore.readActiveTaskGroups([{ sessionId: 'sess-1' }]);
    assert.equal(groups.length, 1);
    assert.equal(groups[0].count, 1);

    let fallbackCalled = false;
    const projectMap = new Map([['-work-repo', '/work/repo']]);
    assert.equal(
      claudeRegistry.resolveProjectPathFromMap(projectMap, '-work-repo', () => { fallbackCalled = true; return '/other'; }),
      '/work/repo',
    );
    assert.equal(fallbackCalled, false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
