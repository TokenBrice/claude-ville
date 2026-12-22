import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { makeTempDir } from './support/tmp.mjs';
import './support/adapter-fixture-env.cjs';
import { MODEL_REVISION } from '../../claudeville/src/config/models.generated.js';

const REPO_ROOT = path.resolve(import.meta.dirname, '../..');
const FIXTURE_ROOT = path.join(REPO_ROOT, 'scripts', 'adapters', 'fixtures', 'claude');

function writeJsonLines(filePath, records) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${records.map(record => JSON.stringify(record)).join('\n')}\n`);
}

test('Claude projects provider records, turn timing, and a canonical working set', () => {
  const root = makeTempDir('claudeville-claude-projection-');
  try {
    const project = path.join(root, 'work', 'projection');
    const projectDir = path.join(root, '.claude', 'projects', project.replaceAll('/', '-'));
    const outside = path.join(root, 'outside');
    fs.mkdirSync(path.join(project, 'src'), { recursive: true });
    fs.mkdirSync(outside, { recursive: true });
    fs.writeFileSync(path.join(project, 'README.md'), 'fixture\n');
    fs.writeFileSync(path.join(project, 'src', 'index.js'), 'export {};\n');
    fs.writeFileSync(path.join(outside, 'secret.js'), 'secret\n');
    fs.symlinkSync(outside, path.join(project, 'link-outside'));

    const now = Date.now();
    writeJsonLines(path.join(root, '.claude', 'history.jsonl'), [
      { sessionId: 'projection-all', project, timestamp: now, model: 'claude-fable-5-1', display: 'Projection fixture' },
      { sessionId: 'projection-minimal', project, timestamp: now - 1, model: 'claude-sonnet-4-5', display: 'Minimal fixture' },
      { sessionId: 'projection-models', project, timestamp: now - 2, display: 'Model switch fixture' },
    ]);
    fs.mkdirSync(projectDir, { recursive: true });
    fs.copyFileSync(path.join(FIXTURE_ROOT, 'all-records.jsonl'), path.join(projectDir, 'projection-all.jsonl'));
    fs.copyFileSync(path.join(FIXTURE_ROOT, 'minimal.jsonl'), path.join(projectDir, 'projection-minimal.jsonl'));
    fs.copyFileSync(path.join(FIXTURE_ROOT, 'models-5-5.jsonl'), path.join(projectDir, 'projection-models.jsonl'));

    const childScript = `
      const { ClaudeAdapter } = require('./claudeville/adapters/claude');
      const { decorateSessionPresentation } = require('./claudeville/adapters/sessionPresentation');
      const adapter = new ClaudeAdapter();
      const sessions = adapter.getActiveSessions(60 * 60 * 1000);
      const all = sessions.find(session => session.sessionId === 'projection-all');
      const minimal = sessions.find(session => session.sessionId === 'projection-minimal');
      const models = sessions.find(session => session.sessionId === 'projection-models');
      process.stdout.write(JSON.stringify({
        all, minimal: decorateSessionPresentation(minimal), models: decorateSessionPresentation(models),
      }));
    `;
    const output = execFileSync(process.execPath, ['-e', childScript], {
      cwd: REPO_ROOT,
      env: { ...process.env, HOME: root, USERPROFILE: root },
      encoding: 'utf8',
    });
    const { all, minimal, models } = JSON.parse(output);

    assert.deepEqual(all.cost, {
      usd: 12.34,
      source: 'provider',
      rateMatch: null,
      rateRevision: MODEL_REVISION,
      unknownModel: false,
    });
    assert.equal(all.estimatedCost, 12.34);
    assert.equal(all.lastTurnDurationMs, 12345);
    assert.equal(all.lastPrompt.length, 200);
    assert.equal(all.todos.length, 13);
    assert.deepEqual(all.todos[1], { subject: 'Task 2', status: 'in_progress', phase: null });
    assert.equal(all.gitBranch, 'feature/transcript-projection');
    assert.equal(all.reasoningEffort, 'high');
    for (const field of ['linesAdded', 'linesRemoved', 'hookErrors', 'modelHistory']) {
      assert.equal(Object.hasOwn(all, field), false, field);
    }
    assert.equal(all.contextWindowMax, 1_000_000);
    assert.equal(all.tokenUsage.contextWindowMax, 1_000_000);
    assert.equal(all.signalSource, 'transcript');
    assert.equal(all.turnStartedAt, Date.parse('2026-09-01T10:00:00.000Z'));
    assert.deepEqual(all.workingSet.map(item => [item.path, item.op, item.source]), [
      ['~/outside/secret.js', 'write', 'transcript'],
      ['src/new.js', 'write', 'transcript'],
      ['src/index.js', 'write', 'transcript'],
      ['README.md', 'read', 'transcript'],
    ]);
    assert.ok(all.workingSet.every(item => Number.isFinite(item.at)));

    assert.equal(minimal.cost.source, 'estimate');
    assert.equal(minimal.cost.unknownModel, false);
    assert.ok(minimal.estimatedCost > 0);
    assert.equal(minimal.lastPrompt, null);
    assert.deepEqual(minimal.todos, []);
    assert.equal(models.model, 'claude-haiku-5-5');
    assert.equal(models.contextWindowMax, 1_000_000);
    assert.equal(models.cost.rateMatch, 'haiku-5-5');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// RG-4, the Claude half: a turn reports only its own duration. A new prompt
// clears the last turn's, so a turn paused on a question (or aborted) never
// re-reports it as its own; its own turn_duration record brings one back.
test('Claude marks a session total that repeats its subagents, and details carry the closing message', (t) => {
  const root = makeTempDir('claudeville-claude-crew-cost-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const project = path.join(root, 'work');
  const projectDir = path.join(root, '.claude', 'projects', project.replaceAll('/', '-'));
  const now = Date.now();
  const ids = ['crewed', 'alone', 'unpriced', 'print', 'running'];
  writeJsonLines(path.join(root, '.claude', 'history.jsonl'), ids.map(sessionId => ({ sessionId, project, timestamp: now, display: 'go' })));
  const at = offset => new Date(now - 60_000 + offset).toISOString();
  const user = (offset, content, fields) => ({ type: 'user', timestamp: at(offset), message: { role: 'user', content }, ...fields });
  const said = (offset, id, stop_reason, ...content) => ({
    type: 'assistant', timestamp: at(offset), message: { id, role: 'assistant', model: 'claude-opus-5-6', stop_reason, content, usage: { input_tokens: 10, output_tokens: 10 } },
  });
  const text = value => ({ type: 'text', text: value });
  const turn = [
    user(0, 'go'),
    said(1, 'a', 'tool_use', text('Looking.'), { type: 'tool_use', id: 'read', name: 'Read', input: {} }),
    user(2, [{ type: 'tool_result', tool_use_id: 'read', content: 'ok' }]),
    said(3, 'b', 'end_turn', text(`## Done\n\n- wrote ${project}/a.js\n- API_TOKEN=abcdefgh`)),
  ];
  const cost = { type: 'cost-state', totalCostUSD: 2 };
  const file = id => path.join(projectDir, `${id}.jsonl`);
  writeJsonLines(file('crewed'), [...turn, cost]);
  writeJsonLines(path.join(projectDir, 'crewed', 'subagents', 'agent-one.jsonl'), turn.map(row => ({ ...row, isSidechain: true })));
  writeJsonLines(file('alone'), [...turn, cost]);
  writeJsonLines(path.join(projectDir, 'alone', 'subagents', 'model-calls', 'call.jsonl'), [{}]);
  writeJsonLines(file('unpriced'), turn);
  writeJsonLines(path.join(projectDir, 'unpriced', 'subagents', 'agent-two.jsonl'), turn.map(row => ({ ...row, isSidechain: true })));
  writeJsonLines(file('print'), turn.map(row => ({ ...row, entrypoint: 'sdk-cli' })));
  writeJsonLines(file('running'), [...turn, user(4, 'more'), said(5, 'c', 'tool_use', text('On it.'), { type: 'tool_use', id: 'x', name: 'Read', input: {} })]);

  const { sessions, details } = JSON.parse(execFileSync(process.execPath, ['-e', `
    const { ClaudeAdapter } = require('./claudeville/adapters/claude');
    const { normalizeSession, normalizeDetail } = require('./claudeville/adapters/index');
    const adapter = new ClaudeAdapter();
    const sessions = Object.fromEntries(adapter.getActiveSessions(3_600_000).map(session => [session.sessionId, normalizeSession(session)]));
    const details = Object.fromEntries(Object.values(sessions).map(session => [session.sessionId,
      normalizeDetail(adapter.getSessionDetail(session.sessionId, ${JSON.stringify(project)}))]));
    process.stdout.write(JSON.stringify({ sessions, details }));
  `], { cwd: REPO_ROOT, env: { ...process.env, HOME: root, USERPROFILE: root, CLAUDEVILLE_DISABLE_GIT_ENRICHMENT: '1' }, encoding: 'utf8' }));

  assert.equal(sessions.crewed.cost.usd, 2);
  assert.equal(sessions.crewed.cost.includesSubagents, true);
  // Neither a session without subagents nor an estimate of its own tokens.
  for (const id of ['alone', 'unpriced', 'subagent-one']) assert.equal('includesSubagents' in sessions[id].cost, false, id);

  const done = { text: '## Done\n\n- wrote $PROJECT/a.js\n- API_TOKEN=[redacted]', truncated: false };
  for (const id of ['crewed', 'print', 'running', 'subagent-one']) assert.deepEqual(details[id].finalMessage, done, id);
  assert.equal('finalMessage' in sessions.crewed, false);
  assert.equal(details.crewed.resumeCommand, `cd '${project}' && claude --resume crewed`);
  assert.equal(details.print.resumeCommand, null);
  assert.equal(details['subagent-one'].resumeCommand, null);
});

test('RG-4: a Claude turn never re-reports the previous turn\'s duration', () => {
  const root = makeTempDir('claudeville-claude-turn-duration-');
  try {
    const project = path.join(root, 'work', 'turns');
    const file = path.join(root, '.claude', 'projects', project.replaceAll('/', '-'), 'turns.jsonl');
    fs.mkdirSync(project, { recursive: true });
    const now = Date.now();
    const at = (agoMs) => new Date(now - agoMs).toISOString();
    const reply = (agoMs, stopReason, content) => ({
      type: 'assistant', timestamp: at(agoMs),
      message: { role: 'assistant', model: 'claude-sonnet-4-5', stop_reason: stopReason, content, usage: { input_tokens: 10, output_tokens: 5 } },
    });
    const prompt = (agoMs, text) => ({ type: 'user', timestamp: at(agoMs), message: { role: 'user', content: [{ type: 'text', text }] } });
    const turnOne = [
      prompt(600_000, 'First task'),
      reply(300_000, 'end_turn', [{ type: 'text', text: 'Done.' }]),
      { type: 'system', subtype: 'turn_duration', durationMs: 300_000, timestamp: at(299_000) },
    ];
    const askingTurn = [
      prompt(60_000, 'Second task'),
      reply(30_000, 'tool_use', [{ type: 'tool_use', id: 'toolu_ask', name: 'AskUserQuestion', input: { questions: [{ question: 'Ship it?' }] } }]),
    ];
    const answeredTurn = [
      { type: 'user', timestamp: at(20_000), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_ask', content: 'Yes' }] } },
      reply(15_000, 'end_turn', [{ type: 'text', text: 'Shipped.' }]),
      { type: 'system', subtype: 'turn_duration', durationMs: 45_000, timestamp: at(14_000) },
    ];
    writeJsonLines(path.join(root, '.claude', 'history.jsonl'), [{ sessionId: 'turns', project, timestamp: now, display: 'Turns' }]);
    const read = (records) => {
      writeJsonLines(file, records);
      const script = `
        const { ClaudeAdapter } = require('./claudeville/adapters/claude');
        const session = new ClaudeAdapter().getActiveSessions(60 * 60 * 1000).find(s => s.sessionId === 'turns');
        process.stdout.write(JSON.stringify({ turnStartedAt: session.turnStartedAt, lastTurnDurationMs: session.lastTurnDurationMs }));
      `;
      return JSON.parse(execFileSync(process.execPath, ['-e', script], {
        cwd: REPO_ROOT, env: { ...process.env, HOME: root, USERPROFILE: root }, encoding: 'utf8',
      }));
    };

    const first = read(turnOne);
    assert.equal(first.lastTurnDurationMs, 300_000);
    const asking = read([...turnOne, ...askingTurn]);
    assert.ok(asking.turnStartedAt > first.turnStartedAt, 'the second turn started');
    assert.equal(asking.lastTurnDurationMs, null, 'the asking turn reports no duration of its own yet');
    // The tool result is no new prompt: the same turn ends with its own record.
    const answered = read([...turnOne, ...askingTurn, ...answeredTurn]);
    assert.equal(answered.turnStartedAt, asking.turnStartedAt);
    assert.equal(answered.lastTurnDurationMs, 45_000);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// PV-1: `api-request-blob` copies carry `message.role` and no timestamp, and
// subagent files hold them without `isSidechain`. Only user and assistant
// records are turns.
test('Claude api-request records never become turns', () => {
  const root = makeTempDir('claudeville-claude-blob-');
  try {
    const project = path.join(root, 'work', 'blob');
    const projectDir = path.join(root, '.claude', 'projects', project.replaceAll('/', '-'));
    fs.mkdirSync(project, { recursive: true });
    fs.mkdirSync(path.join(projectDir, 'blob-main', 'subagents'), { recursive: true });
    fs.copyFileSync(path.join(FIXTURE_ROOT, 'api-request-blob.jsonl'), path.join(projectDir, 'blob-main.jsonl'));
    fs.copyFileSync(
      path.join(FIXTURE_ROOT, 'api-request-blob-child.jsonl'),
      path.join(projectDir, 'blob-main', 'subagents', 'agent-blobchild.jsonl'),
    );
    writeJsonLines(path.join(root, '.claude', 'history.jsonl'), [
      { sessionId: 'blob-main', project, timestamp: Date.now(), display: 'Blob fixture' },
    ]);

    const childScript = `
      const { ClaudeAdapter } = require('./claudeville/adapters/claude');
      const adapter = new ClaudeAdapter();
      const sessions = adapter.getActiveSessions(60 * 60 * 1000);
      const main = sessions.find(session => session.sessionId === 'blob-main');
      const child = sessions.find(session => session.sessionId === 'subagent-blobchild');
      const detail = adapter.getSessionDetail('blob-main', ${JSON.stringify(project)});
      process.stdout.write(JSON.stringify({ main, child, detail }));
      adapter.shutdown();
    `;
    const { main, child, detail } = JSON.parse(execFileSync(process.execPath, ['-e', childScript], {
      cwd: REPO_ROOT,
      env: { ...process.env, HOME: root, USERPROFILE: root },
      encoding: 'utf8',
    }));

    // A closed turn stays closed behind the copies a later request writes.
    assert.equal(main.turnState, 'awaiting_input');
    assert.equal(main.signalCertainty, 'observed');
    assert.deepEqual(main.sendMessages.map(edge => [edge.recipient, edge.ts]), [
      ['researcher', '2026-09-01T13:03:05.000Z'],
    ]);
    assert.deepEqual(detail.toolHistory.map(row => [row.tool, row.ts]), [
      ['Agent', '2026-09-01T13:00:05.000Z'],
      ['SendMessage', '2026-09-01T13:03:05.000Z'],
    ]);
    assert.ok(detail.messages.length > 0);
    assert.ok(detail.messages.every(message => ['user', 'assistant'].includes(message.role) && message.ts));

    // A subagent's pending tool stays pending behind its unflagged copies.
    assert.equal(child.turnState, 'tool_pending');
    assert.equal(child.pendingTool, 'Bash');
    assert.equal(child.pendingSince, Date.parse('2026-09-01T13:00:45.000Z'));
    assert.equal(child.agentName, 'Survey the parser');
    assert.equal(child.subagentKind, 'Explore');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// PV-4b: Claude Code's synthetic API-error record ends the turn in error.
// It never names the model and its harness text never speaks.
test('PV-4b: a Claude turn that died on an API error reads ERRORED, silent', async () => {
  const { resolveAgentStatus } = await import('../../claudeville/src/domain/services/StatusResolver.js');
  const root = makeTempDir('claudeville-claude-api-error-');
  try {
    const project = path.join(root, 'work', 'api-error');
    const projectDir = path.join(root, '.claude', 'projects', project.replaceAll('/', '-'));
    fs.mkdirSync(project, { recursive: true });
    fs.mkdirSync(projectDir, { recursive: true });
    fs.copyFileSync(path.join(FIXTURE_ROOT, 'api-error.jsonl'), path.join(projectDir, 'err-main.jsonl'));
    const now = Date.parse('2026-09-01T15:00:45.000Z');
    writeJsonLines(path.join(root, '.claude', 'history.jsonl'), [
      { sessionId: 'err-main', project, timestamp: now, display: 'API error fixture' },
    ]);
    const childScript = `
      Date.now = () => ${now};
      const { ClaudeAdapter } = require('./claudeville/adapters/claude');
      const adapter = new ClaudeAdapter();
      const main = adapter.getActiveSessions(2 * 60 * 1000).find(session => session.sessionId === 'err-main');
      adapter.shutdown();
      process.stdout.write(JSON.stringify(main));
    `;
    const main = JSON.parse(execFileSync(process.execPath, ['-e', childScript], {
      cwd: REPO_ROOT,
      env: { ...process.env, HOME: root, USERPROFILE: root },
      encoding: 'utf8',
    }));
    assert.equal(main.turnState, 'awaiting_input');
    assert.deepEqual(main.apiError, { kind: 'server_error', status: 522, at: Date.parse('2026-09-01T15:00:40.000Z') });
    assert.equal(resolveAgentStatus({ status: 'active', lastActivity: now, ...main }, { now }), 'errored');
    assert.equal(main.model, 'claude-opus-5-5');
    assert.ok(!String(main.dialogue?.full || main.dialogue?.text || '').includes('API Error'), 'the harness text never speaks');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// PV-13: narration cut at the projection bound says it was cut.
test('PV-13: a cut Claude narration block ends in an ellipsis', async () => {
  const { _test } = (await import('../../claudeville/adapters/claude.js')).default;
  const { makeDialogue } = (await import('../../claudeville/adapters/dialogue.js')).default;
  const long = `${'The parser walks every token and records its span. '.repeat(8)}Done.`;
  const projected = _test.projectClaudeTailEntry({
    type: 'assistant', timestamp: '2026-09-01T15:00:00.000Z',
    message: { role: 'assistant', content: [{ type: 'text', text: long }, { type: 'thinking', thinking: long }, { type: 'text', text: 'Short.' }] },
  });
  const [text, thinking, short] = projected.message.content;
  assert.equal(text.text.length, 200);
  assert.ok(text.text.endsWith('…'));
  assert.ok(thinking.thinking.endsWith('…'));
  assert.equal(short.text, 'Short.');
  const dialogue = makeDialogue({ text: text.text, kind: 'assistant', source: 'claude.text', observedAt: Date.now() });
  assert.ok(dialogue.full.endsWith('…'), 'the narration panel shows the cut');
});

// PV-2 (Q2): a lead that closes its turn while its own background crew
// works is waiting on that crew, not on you. Real shapes: an async `Agent`
// launch, a `run_in_background` build, a watch ended by `TaskStop`, a queued
// `<task-notification>` and its delivery as a user record.
test('PV-2: a closed turn waits on its own background crew until the crew reports back', async () => {
  const { resolveAgentStatus } = await import('../../claudeville/src/domain/services/StatusResolver.js');
  const root = makeTempDir('claudeville-claude-crew-');
  try {
    const project = path.join(root, 'work', 'crew');
    const projectDir = path.join(root, '.claude', 'projects', project.replaceAll('/', '-'));
    fs.mkdirSync(project, { recursive: true });
    const lines = fs.readFileSync(path.join(FIXTURE_ROOT, 'background-crew.jsonl'), 'utf8')
      .replaceAll('__PROJECT__', project).trimEnd().split('\n');
    const mainFile = path.join(projectDir, 'crew-main.jsonl');
    const childFile = path.join(projectDir, 'crew-main', 'subagents', 'agent-crewchild.jsonl');
    fs.mkdirSync(path.dirname(childFile), { recursive: true });
    // The child's last line is an open tool call; two more records answer it
    // and close its turn.
    const childLines = [
      ...fs.readFileSync(path.join(FIXTURE_ROOT, 'background-crew-child.jsonl'), 'utf8').trimEnd().split('\n'),
      JSON.stringify({ type: 'user', uuid: 'k3', timestamp: '2026-09-01T14:00:31.000Z', isSidechain: true, agentId: 'crewchild', sessionId: 'crew-main',
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_k1', content: 'No matches.' }] } }),
      JSON.stringify({ type: 'assistant', uuid: 'k4', timestamp: '2026-09-01T14:00:40.000Z', isSidechain: true, agentId: 'crewchild', sessionId: 'crew-main',
        message: { role: 'assistant', model: 'claude-opus-5-5', stop_reason: 'end_turn', content: [{ type: 'text', text: 'Nothing left to do.' }] } }),
    ];
    const now = Date.parse('2026-09-01T14:02:10.000Z');
    writeJsonLines(path.join(root, '.claude', 'history.jsonl'), [
      { sessionId: 'crew-main', project, timestamp: now, display: 'Crew fixture' },
    ]);

    const childScript = `
      const fs = require('fs');
      Date.now = () => ${now};
      const { ClaudeAdapter } = require('./claudeville/adapters/claude');
      const lines = ${JSON.stringify(lines)};
      const adapter = new ClaudeAdapter();
      const childLines = ${JSON.stringify(childLines)};
      const at = (count, childAgeMs = 0, childCount = 2) => {
        fs.writeFileSync(${JSON.stringify(mainFile)}, lines.slice(0, count).join('\\n') + '\\n');
        fs.writeFileSync(${JSON.stringify(childFile)}, childLines.slice(0, childCount).join('\\n') + '\\n');
        const childAt = (${now} - childAgeMs) / 1000;
        fs.utimesSync(${JSON.stringify(childFile)}, childAt, childAt);
        const main = adapter.getActiveSessions(2 * 60 * 1000).find(session => session.sessionId === 'crew-main');
        return { turnState: main.turnState, awaitingSince: main.awaitingSince, backgroundPending: main.backgroundPending };
      };
      const cuts = {
        closed: at(10),
        childInTool: at(10, 10 * 60 * 1000),
        childLost: at(10, 31 * 60 * 1000),
        childThinking: at(10, 4 * 60 * 1000, 3),
        childSilent: at(10, 6 * 60 * 1000, 3),
        childDone: at(10, 10 * 60 * 1000, 4),
        queuedNotice: at(11),
        crewHome: at(15),
      };
      adapter.shutdown();
      process.stdout.write(JSON.stringify(cuts));
    `;
    const cuts = JSON.parse(execFileSync(process.execPath, ['-e', childScript], {
      cwd: REPO_ROOT,
      env: { ...process.env, HOME: root, USERPROFILE: root },
      encoding: 'utf8',
    }));
    const status = cut => resolveAgentStatus({ status: 'active', lastActivity: now, ...cut }, { now });

    // The agent and the build are out; the watch was stopped.
    assert.equal(cuts.closed.turnState, 'awaiting_input');
    assert.deepEqual(cuts.closed.backgroundPending, {
      count: 2, kinds: ['agent', 'bash'], since: Date.parse('2026-09-01T14:00:02.000Z'),
    });
    assert.equal(status(cuts.closed), 'working', 'waiting on crew is working-family, never COMPLETED');
    // A long tool call writes nothing until it returns, so silence with the
    // child's turn open is work, for a bounded time. A closed turn is not.
    for (const cut of ['childInTool', 'childThinking']) {
      assert.deepEqual(cuts[cut].backgroundPending?.kinds, ['agent', 'bash'], cut);
      assert.equal(status(cuts[cut]), 'working', `${cut}: never your move while the crew works`);
    }
    for (const cut of ['childLost', 'childSilent', 'childDone']) {
      assert.deepEqual(cuts[cut].backgroundPending, {
        count: 1, kinds: ['bash'], since: Date.parse('2026-09-01T14:00:04.000Z'),
      }, cut);
    }
    // The queued notice already ends the build, before the lead reads it.
    assert.equal(cuts.queuedNotice.turnState, 'awaiting_input');
    assert.deepEqual(cuts.queuedNotice.backgroundPending?.kinds, ['agent']);
    // With the crew home, the closed turn is the user's move again.
    assert.equal(cuts.crewHome.turnState, 'awaiting_input');
    assert.equal(cuts.crewHome.backgroundPending, null);
    assert.equal(status(cuts.crewHome), 'completed');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
