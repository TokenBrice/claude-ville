// Claude workflows and crews: what the lead still waits on, which helpers are
// done or gone, who they are, how far the run is, and what it has cost.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import test from 'node:test';
import { makeTempDir } from './support/tmp.mjs';
import './support/adapter-fixture-env.cjs';
import { resolveAgentStatus } from '../../claudeville/src/domain/services/StatusResolver.js';

const home = makeTempDir('claudeville-workflow-crew-');
process.env.HOME = home;
process.env.HOBOTNICA_HOME = path.join(home, 'hobotnica');
process.env.CLAUDEVILLE_DISABLE_GIT_ENRICHMENT = '1';
const require = createRequire(import.meta.url);
const { ClaudeAdapter } = require('../../claudeville/adapters/claude');
const { normalizeSession } = require('../../claudeville/adapters/index');
const { SessionResidency } = require('../../claudeville/services/sessionResidency');
const { HobotnicaPushStore } = require('../../claudeville/adapters/hobotnicaPush');
const { clearT3Cache, readT3ActiveDelegates } = require('../../claudeville/adapters/t3code');
let nodeSqlite = null;
try { nodeSqlite = require('node:sqlite'); } catch { /* unavailable */ }
test.after(() => fs.rmSync(home, { recursive: true, force: true }));

const MIN = 60_000;
const THRESHOLD = 2 * MIN;
const now = Date.now();
const project = path.join(home, 'work');
const projectDir = path.join(home, '.claude', 'projects', project.replaceAll('/', '-'));
const iso = ago => new Date(now - ago).toISOString();
const write = (file, rows, ago = 0) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, rows.map(row => JSON.stringify(row)).join('\n') + '\n');
  fs.utimesSync(file, (now - ago) / 1000, (now - ago) / 1000);
};
const append = (file, rows, ago = 0) => {
  fs.appendFileSync(file, rows.map(row => JSON.stringify(row)).join('\n') + '\n');
  fs.utimesSync(file, (now - ago) / 1000, (now - ago) / 1000);
};

const user = (ago, content, fields) => ({ type: 'user', timestamp: iso(ago), message: { role: 'user', content }, ...fields });
const said = (ago, stop_reason, content, fields) => ({
  type: 'assistant', timestamp: iso(ago),
  message: { role: 'assistant', model: 'claude-opus-5-6', stop_reason, content }, ...fields,
});
const text = value => ({ type: 'text', text: value });
const call = (id, name, input = {}) => ({ type: 'tool_use', id, name, input });
const result = (ago, id, fields = {}, toolUseResult) => user(ago, [{ type: 'tool_result', tool_use_id: id, content: 'ok', ...fields }], { toolUseResult });
const side = rows => rows.map(row => ({ ...row, isSidechain: true }));

const leadFile = id => path.join(projectDir, `${id}.jsonl`);
const crewDir = id => path.join(projectDir, id, 'subagents');
const runDir = (id, runId) => path.join(crewDir(id), 'workflows', runId);
const launched = (ago, runId) => result(ago, `call-${runId}`, {}, {
  status: 'async_launched', taskType: 'local_workflow', taskId: `task-${runId}`, runId, workflowName: 'review',
});
const notice = (ago, runId, status = 'completed') => ({
  type: 'queue-operation', operation: 'enqueue', timestamp: iso(ago),
  content: `<task-notification><task-id>task-${runId}</task-id><tool-use-id>call-${runId}</tool-use-id><status>${status}</status></task-notification>`,
});
// A lead that launched `runIds` and closed its turn.
const waitingLead = (id, runIds, { ago = 10 * MIN, extra = [], fileAgo = 0 } = {}) => write(leadFile(id), [
  user(ago + 3000, 'review it'),
  said(ago + 2000, 'tool_use', runIds.map(runId => call(`call-${runId}`, 'Workflow'))),
  ...runIds.map(runId => launched(ago + 1000, runId)),
  said(ago, 'end_turn', [text('Running.')]),
  ...extra,
], fileAgo);
const helper = (id, runId, agentId, rows, { ago = 0, meta = {} } = {}) => {
  const file = path.join(runDir(id, runId), `agent-${agentId}.jsonl`);
  write(file, side(rows), ago);
  fs.writeFileSync(file.replace('.jsonl', '.meta.json'), JSON.stringify({ agentType: 'workflow-subagent', ...meta }));
  return file;
};
const journalFile = (id, runId) => path.join(runDir(id, runId), 'journal.jsonl');
const started = (agentId, phase = null) => ({ type: 'started', key: `v2:${agentId}`, agentId, label: agentId, phase });
const answered = agentId => ({ type: 'result', key: `v2:${agentId}`, agentId, result: { ok: true } });
const midCall = ago => [user(ago + 1000, 'go'), said(ago, 'tool_use', [call('b1', 'Bash', { command: 'npm test' })])];
const structured = (ago, fields) => [
  user(ago + 2000, 'go'),
  said(ago + 1000, 'tool_use', [call('s1', 'StructuredOutput', { ok: true })]),
  result(ago, 's1', fields),
];

const adapterFor = (records = {}) => new ClaudeAdapter({ readProcess: pid => records[pid] ?? null });
const scan = (adapter = adapterFor()) => adapter.getActiveSessions(THRESHOLD).map(session => normalizeSession(session));
const find = (sessions, id) => sessions.find(session => session.sessionId === id);
const reset = () => fs.rmSync(path.join(home, '.claude'), { recursive: true, force: true });
const register = (pid, sessionId, fields) => write(path.join(home, '.claude', 'sessions', `${pid}.json`), [{
  pid, sessionId, procStart: String(pid), startedAt: now - 60 * MIN, status: 'idle', statusUpdatedAt: now - 9 * MIN, ...fields,
}]);
test.beforeEach(() => {
  reset();
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
});

test('a lead waits on its workflow until the run reports or dies', () => {
  waitingLead('live', ['r1']);
  write(journalFile('live', 'r1'), [started('a1')], 8 * MIN);
  // Eight silent minutes inside one tool call is work, not the end.
  helper('live', 'r1', 'a1', midCall(8 * MIN), { ago: 8 * MIN });
  waitingLead('reported', ['r2'], { extra: [notice(1000, 'r2')] });
  write(journalFile('reported', 'r2'), [started('a2'), answered('a2')], 2000);
  waitingLead('dead', ['r3'], { ago: 50 * MIN });
  write(journalFile('dead', 'r3'), [started('a3')], 45 * MIN);
  helper('dead', 'r3', 'a3', midCall(45 * MIN), { ago: 45 * MIN });
  waitingLead('fresh', ['r4'], { ago: 5000 });

  const sessions = scan();
  const live = find(sessions, 'live');
  assert.equal(live.turnState, 'awaiting_input');
  assert.deepEqual(live.backgroundPending, { count: 1, kinds: ['workflow'], since: now - 10 * MIN - 1000 });
  assert.equal(resolveAgentStatus(live), 'working', 'not your move yet');
  for (const id of ['reported', 'dead']) {
    assert.equal(find(sessions, id).backgroundPending, null, id);
    assert.equal(resolveAgentStatus(find(sessions, id)), 'completed', id);
  }
  assert.equal(find(sessions, 'fresh').backgroundPending?.count, 1, 'a run that has written nothing yet');
  assert.equal(resolveAgentStatus({
    turnState: 'tool_pending', pendingTool: 'Poll', backgroundPending: { count: 1, kinds: ['workflow'] }, status: 'active',
  }), 'working');
});

test('a run ends with the process that ran it', () => {
  for (const [id, pid] of [['quit', 11], ['resumed', 12], ['running', 13]]) {
    waitingLead(id, [`run-${id}`]);
    write(journalFile(id, `run-${id}`), [started(`a-${id}`)], 1 * MIN);
    helper(id, `run-${id}`, `a-${id}`, midCall(1 * MIN), { ago: 1 * MIN });
    register(pid, id, id === 'resumed' ? { startedAt: now - 30_000, statusUpdatedAt: now - 20_000 } : {});
  }
  const sessions = scan(adapterFor({ 11: { dead: true }, 12: { start: '12' }, 13: { start: '13' } }));
  assert.equal(find(sessions, 'quit').backgroundPending, null);
  assert.equal(find(sessions, 'resumed').backgroundPending, null, 'a new process does not carry the old run');
  assert.equal(find(sessions, 'running').backgroundPending?.count, 1);
  assert.equal(find(sessions, 'subagent-a-quit').turnState, 'awaiting_input');
  assert.equal(find(sessions, 'subagent-a-resumed').turnState, 'awaiting_input');
  assert.equal(find(sessions, 'subagent-a-running').turnState, 'tool_pending');
});

test('a live process vouches for a quiet run until its end notice', () => {
  const procs = {};
  const quiet = (id, pid, ago, rows, fields) => {
    waitingLead(id, [`r-${id}`], { ago: 40 * MIN, fileAgo: 40 * MIN });
    write(journalFile(id, `r-${id}`), [started(`a-${id}`)], 40 * MIN);
    helper(id, `r-${id}`, `a-${id}`, rows, { ago });
    register(pid, id, { statusUpdatedAt: now - 39 * MIN, ...fields });
    procs[pid] = { start: String(pid) };
  };
  const thinking = [...midCall(7 * MIN), result(6 * MIN, 'b1')];
  quiet('thinking', 31, 6 * MIN, thinking);
  quiet('building', 32, 31 * MIN, midCall(31 * MIN));
  quiet('undated', 33, 6 * MIN, thinking, { startedAt: undefined });
  const adapter = adapterFor(procs);
  const sessions = scan(adapter);
  for (const id of ['thinking', 'building']) {
    assert.equal(resolveAgentStatus(find(sessions, id)), 'working', id);
    assert.equal(find(sessions, id).crewProgress?.started, 1, id);
  }
  assert.equal(find(sessions, 'undated').backgroundPending, null, 'nothing says the process launched it');
  append(leadFile('building'), [notice(0, 'r-building')]);
  assert.equal(resolveAgentStatus(find(scan(adapter), 'building')), 'completed');
});

test('quitting Claude, which removes its pid file, ends the crew', (t) => {
  const procs = { 21: { start: '21' }, 22: { start: '22' } };
  for (const [id, pid, entrypoint] of [['cli', 21, 'cli'], ['thread', 22, 'hobotnica']]) {
    waitingLead(id, [`r-${id}`], { fileAgo: 10 * MIN });
    write(journalFile(id, `r-${id}`), [started(`a-${id}`)], 10 * MIN);
    register(pid, id, { entrypoint });
  }
  helper('cli', 'r-cli', 'a-cli', midCall(30_000), { ago: 30_000 });
  helper('thread', 'r-thread', 'a-thread', midCall(5 * MIN), { ago: 5 * MIN });
  let clock = now;
  t.mock.method(Date, 'now', () => clock);
  const adapter = adapterFor(procs);
  const residency = new SessionResidency({
    registrySettled: session => adapter.registrySettled(session),
    threadState: session => (session.sessionId === 'thread' ? {} : null),
  });
  const listed = () => residency.merge(scan(adapter), clock);
  const waiting = () => {
    const sessions = listed();
    return ['cli', 'thread'].map(id => resolveAgentStatus(find(sessions, id)));
  };
  assert.deepEqual(waiting(), ['working', 'working']);
  for (const pid of [21, 22]) fs.unlinkSync(path.join(home, '.claude', 'sessions', `${pid}.json`));
  clock += 1000;
  assert.deepEqual(waiting(), ['working', 'working'], 'the process still runs');
  assert.equal(adapter.registryProcessChanged(), false);

  for (const pid of [21, 22]) procs[pid] = { dead: true };
  assert.equal(adapter.registryProcessChanged(), true);
  clock += 1000;
  const sessions = listed();
  assert.equal(find(sessions, 'cli').sessionEndedAt, clock);
  assert.equal(find(sessions, 'subagent-a-cli').turnState, 'awaiting_input');
  assert.equal(resolveAgentStatus(find(sessions, 'thread')), 'completed', 'its open thread is your move');
  for (const later of [1, 3, 60]) {
    clock = now + later * MIN;
    const left = listed().filter(session => !session.sessionEndedAt && session.turnState !== 'awaiting_input');
    assert.deepEqual(left, [], `${later} min`);
  }
  const [thread, ...others] = listed();
  assert.deepEqual([thread.sessionId, resolveAgentStatus(thread), others.length], ['thread', 'completed', 0]);
});

test('a StructuredOutput answer and an interruption close the turn', () => {
  waitingLead('lead', ['r']);
  helper('lead', 'r', 'done', structured(1000));
  helper('lead', 'r', 'refused', structured(1000, { is_error: true }));
  const [prompt, answer, output] = structured(1000);
  helper('lead', 'r', 'buffered', [prompt, output, answer]);
  helper('lead', 'r', 'cut', [...midCall(3000), result(2000, 'b1', { is_error: true }), user(1000, [text('[Request interrupted by user for tool use]')])]);
  helper('lead', 'r', 'quoted', [...midCall(3000), result(2000, 'b1'), user(1000, 'It said [Request interrupted by user], why?')]);
  const sessions = scan();
  const state = id => find(sessions, `subagent-${id}`).turnState;
  assert.equal(state('done'), 'awaiting_input');
  assert.equal(find(sessions, 'subagent-done').awaitingSince, now - 1000);
  assert.equal(resolveAgentStatus(find(sessions, 'subagent-done')), 'completed');
  assert.equal(state('refused'), 'working', 'a rejected answer is tried again');
  assert.equal(state('buffered'), 'awaiting_input', 'the result may be written before its call');
  assert.equal(state('cut'), 'awaiting_input');
  assert.equal(state('quoted'), 'working');
  assert.deepEqual([find(sessions, 'lead').taskProgress.done, find(sessions, 'lead').taskProgress.total], [3, 5]);
});

test('an interrupted lead keeps its last closing message and reopens on the next prompt', () => {
  const file = leadFile('lead');
  write(file, [
    user(9000, 'one'), said(8000, 'end_turn', [text('First answer.')]),
    user(7000, 'two'), said(6000, 'tool_use', [text('Half a thought'), call('b', 'Bash')]),
    user(5000, '[Request interrupted by user]'),
  ]);
  const adapter = adapterFor();
  const lead = find(scan(adapter), 'lead');
  assert.equal(lead.turnState, 'awaiting_input');
  assert.equal(lead.awaitingSince, now - 5000);
  assert.equal(adapter.getSessionDetail('lead', project).finalMessage?.text, 'First answer.');
  append(file, [user(4000, 'three')]);
  assert.equal(find(scan(adapter), 'lead').turnState, 'working');
});

test('a stopped workflow or agent leaves no working helpers behind', () => {
  const adapter = adapterFor();
  let clock = now;
  const residency = new SessionResidency({ registrySettled: session => adapter.registrySettled(session) });
  const agentFile = path.join(crewDir('lead'), 'agent-task.jsonl');
  waitingLead('lead', ['r'], {
    extra: [user(9 * MIN, 'and this'), said(9 * MIN, 'tool_use', [call('call-task', 'Agent')]),
      result(9 * MIN, 'call-task', {}, { isAsync: true, agentId: 'task' }), said(9 * MIN, 'end_turn', [text('Both running.')])],
  });
  write(journalFile('lead', 'r'), [started('stuck')], 1 * MIN);
  const stuckFile = helper('lead', 'r', 'stuck', midCall(1 * MIN), { ago: 1 * MIN });
  write(agentFile, side(midCall(1 * MIN)), 1 * MIN);
  const helpers = sessions => sessions.filter(session => session.parentSessionId).map(session => [session.sessionId, session.turnState]);
  assert.deepEqual(helpers(residency.merge(scan(adapter), clock)).sort(), [
    ['subagent-stuck', 'tool_pending'], ['subagent-task', 'tool_pending'],
  ]);
  // Ten quiet minutes later both are still inside their call.
  for (const file of [stuckFile, agentFile]) fs.utimesSync(file, (now - 10 * MIN) / 1000, (now - 10 * MIN) / 1000);
  clock += 1000;
  assert.equal(helpers(residency.merge(scan(adapter), clock)).length, 2);

  append(leadFile('lead'), [notice(0, 'r', 'killed'), said(0, 'tool_use', [call('stop', 'TaskStop', { task_id: 'task' })]), result(0, 'stop')]);
  clock += 1000;
  assert.deepEqual(helpers(residency.merge(scan(adapter), clock)), []);

  // Inside the active window a stopped helper is listed as finished.
  for (const file of [stuckFile, agentFile]) fs.utimesSync(file, (now - 1000) / 1000, (now - 1000) / 1000);
  assert.deepEqual(helpers(scan(adapter)).map(([, state]) => state), ['awaiting_input', 'awaiting_input']);
});

test('an agent that speaks after its end notice is working again', () => {
  waitingLead('lead', [], { extra: [
    result(9 * MIN, 'call-task', {}, { isAsync: true, agentId: 'task' }),
    { ...notice(5 * MIN, 'x'), content: '<task-notification><task-id>task</task-id><status>completed</status></task-notification>' },
  ] });
  write(path.join(crewDir('lead'), 'agent-task.jsonl'), side(midCall(1000)), 1000);
  assert.equal(find(scan(), 'subagent-task').turnState, 'tool_pending');
});

test('workflow helpers carry their label and phase', () => {
  waitingLead('lead', ['r']);
  helper('lead', 'r', 'named', midCall(1000), { meta: { description: 'review:gpu', workflowPhase: 'Review' } });
  helper('lead', 'r', 'bare', midCall(1000));
  const sessions = scan();
  const named = find(sessions, 'subagent-named');
  assert.equal(named.agentName, 'review:gpu');
  assert.equal(named.workflowPhase, 'Review');
  assert.equal(named.workflowId, 'r');
  assert.equal(find(sessions, 'subagent-bare').agentName, null);
  assert.equal(find(sessions, 'subagent-bare').workflowPhase, null);
});

test('a call-started row is a pending call until its tool row or result', () => {
  const file = leadFile('lead');
  const begun = (ago, id, name, input) => ({ type: 'call-started', timestamp: iso(ago), toolUseId: id, name, input });
  write(file, [
    user(9 * MIN, 'go'),
    said(8 * MIN, 'tool_use', [call('old', 'Bash', { command: 'ls' })]), result(8 * MIN, 'old'),
    begun(7 * MIN, 'long', 'Read', { file_path: '/x/notes.md' }),
  ]);
  const adapter = adapterFor();
  const lead = () => find(scan(adapter), 'lead');
  assert.deepEqual([lead().turnState, lead().pendingTool, lead().pendingSince], ['tool_pending', 'Read', now - 7 * MIN]);
  assert.deepEqual([lead().lastTool, lead().lastToolInput], ['Read', 'notes.md']);

  // The result is often written before the tool row.
  append(file, [result(6 * MIN, 'long')]);
  assert.equal(lead().turnState, 'working');
  append(file, [said(7 * MIN, 'tool_use', [call('long', 'Read', { file_path: '/x/notes.md' })])]);
  assert.equal(lead().turnState, 'working', 'the late tool row is not a new call');

  append(file, [begun(5 * MIN, 'script', 'REPL', { description: 'Run the checks' })]);
  assert.deepEqual(lead().script, { tool: 'REPL', description: 'Run the checks', since: now - 5 * MIN });
  append(file, [said(4 * MIN, 'tool_use', [call('script', 'REPL', { description: 'Run the checks' })])]);
  assert.equal(lead().pendingSince, now - 5 * MIN, 'the tool row keeps the start');
  append(file, [begun(4 * MIN, 'script', 'REPL', {}), result(3 * MIN, 'script'), said(2 * MIN, 'end_turn', [text('Done.')])]);
  assert.equal(lead().turnState, 'awaiting_input');
});

test('an idle process has no call left open by the one that died', () => {
  const begun = { type: 'call-started', timestamp: iso(9 * MIN), toolUseId: 'open', name: 'REPL', input: { description: 'Run the checks' } };
  const toolRow = said(9 * MIN, 'tool_use', [call('open', 'Bash', { command: 'npm test' })]);
  const cases = [
    ['restarted', begun, { startedAt: now - 5 * MIN }, 'awaiting_input'],
    ['reopened', begun, {}, 'awaiting_input'],
    ['row', toolRow, { startedAt: now - 5 * MIN }, 'awaiting_input'],
    ['own', toolRow, {}, 'tool_pending'],
    ['busy', begun, { status: 'busy' }, 'tool_pending'],
  ];
  const procs = {};
  for (const [index, [id, row, fields]] of cases.entries()) {
    write(leadFile(id), [user(10 * MIN, 'go'), row], 9 * MIN);
    register(41 + index, id, { statusUpdatedAt: now - 4 * MIN, ...fields });
    procs[41 + index] = { start: String(41 + index) };
  }
  const sessions = scan(adapterFor(procs));
  for (const [id, , , turnState] of cases) assert.equal(find(sessions, id).turnState, turnState, id);
  const lead = find(sessions, 'restarted');
  assert.deepEqual([lead.pendingTool, lead.script, lead.awaitingSince], [null, null, now - 4 * MIN]);
  assert.equal(resolveAgentStatus(lead), 'completed');
});

test('crewProgress counts a run from its journal', () => {
  waitingLead('counted', ['r']);
  const journal = journalFile('counted', 'r');
  write(journal, [{ type: 'launched' }, started('a', 'Find'), started('b', 'Find'), answered('a'), started('c', 'Check')]);
  helper('counted', 'r', 'b', [...midCall(3000), user(1000, '[Request interrupted by user]')]);
  helper('counted', 'r', 'c', midCall(1000));
  const adapter = adapterFor();
  const progress = () => find(scan(adapter), 'counted').crewProgress;
  assert.deepEqual(progress(), { started: 3, done: 1, failed: 1, phase: 'Check', source: 'workflow' });

  // A torn row waits for its end; rows already read are not read again.
  const row = JSON.stringify(answered('c'));
  fs.appendFileSync(journal, row.slice(0, 20));
  assert.equal(progress().done, 1);
  const reads = [];
  const { readSync } = fs;
  fs.readSync = (fd, buffer, offset, length, position) => {
    reads.push([length, position]);
    return readSync(fd, buffer, offset, length, position);
  };
  try {
    const seen = fs.statSync(journal).size - 20;
    fs.appendFileSync(journal, `${row.slice(20)}\n`);
    assert.equal(progress().done, 2);
    assert.deepEqual(reads, [
      [256, seen - 256], [row.length + 1, seen], [256, seen + row.length + 1 - 256],
    ], 'only the append and its two bounded guards are read');
    progress();
    assert.equal(reads.length, 3);
  } finally {
    fs.readSync = readSync;
  }

  append(leadFile('counted'), [notice(0, 'r')]);
  assert.deepEqual(progress(), { started: 3, done: 2, failed: 1, phase: 'Check', source: 'workflow' }, 'the outcome stays for the active window');
  fs.utimesSync(journal, (now - 5 * MIN) / 1000, (now - 5 * MIN) / 1000);
  assert.equal(progress(), null);
});

test('crewProgress adds up the runs still going', () => {
  waitingLead('several', ['r1', 'r2', 'r3'], { extra: [notice(1000, 'r3')] });
  write(journalFile('several', 'r1'), [started('a', 'One'), answered('a')], 2000);
  write(journalFile('several', 'r2'), [started('b', 'Two')], 1000);
  write(journalFile('several', 'r3'), [started('c', 'Three')], 0);
  const lead = find(scan(), 'several');
  assert.equal(lead.backgroundPending.count, 2);
  assert.deepEqual(lead.crewProgress, { started: 2, done: 1, failed: 0, phase: 'Two', source: 'workflow' });
});

test('a reported total that misses spend is partial and never lowers the figure', () => {
  const spent = (ago, id, output) => {
    const row = said(ago, 'end_turn', [text('ok')]);
    Object.assign(row.message, { id, usage: { input_tokens: 0, output_tokens: output } });
    return row;
  };
  const own = [user(9000, 'go'), spent(8000, 'm1', 1_000_000)];
  const total = usd => ({ type: 'cost-state', totalCostUSD: usd });
  const crew = (id, output) => write(path.join(crewDir(id), `agent-${id}-x.jsonl`), side([user(9000, 'go'), spent(8000, 'm2', output)]));
  write(leadFile('priced'), own);
  const adapter = adapterFor();
  const listed = () => scan(adapter);
  listed();
  const { estimateCost } = require('../../claudeville/adapters/sessionPresentation');
  const usd = estimateCost({ output: 1_000_000 }, 'claude-opus-5-6', 'claude').usd;
  assert.ok(usd > 1);

  write(leadFile('sound'), [...own, total(usd * 3)]);
  crew('sound', 2_000_000);
  write(leadFile('missed'), [...own, total(usd * 2)]);
  crew('missed', 3_000_000);
  write(leadFile('lowered'), [...own, total(usd * 3), spent(7000, 'm3', 1_000_000), total(usd * 2)]);
  crew('lowered', 1);
  write(leadFile('alone'), [...own, total(usd * 0.5)]);
  listed();
  const sessions = listed();
  const cost = id => find(sessions, id).cost;
  assert.deepEqual([cost('sound').usd, cost('sound').includesSubagents, cost('sound').availability], [usd * 3, true, undefined]);
  assert.deepEqual([cost('missed').usd, cost('missed').includesSubagents, cost('missed').availability], [usd * 2, undefined, 'partial']);
  assert.deepEqual([cost('lowered').usd, cost('lowered').includesSubagents, cost('lowered').availability], [usd * 4, undefined, 'partial']);
  assert.deepEqual([cost('alone').usd, cost('alone').source, cost('alone').availability], [usd, 'mixed', undefined]);
});

test('a lead keeps what its helpers cost after they leave, across a restart too', async () => {
  const spent = (output, ago = 1000) => {
    const row = said(ago, 'end_turn', [text('ok')]);
    Object.assign(row.message, { id: `m-${output}-${ago}`, usage: { input_tokens: 0, output_tokens: output } });
    return row;
  };
  const { estimateCost } = require('../../claudeville/adapters/sessionPresentation');
  const usd = output => estimateCost({ output }, 'claude-opus-5-6', 'claude').usd;
  const settled = async (adapter) => {
    for (let i = 0; adapter.readingHelpers && i < 500; i++) await new Promise(resolve => setTimeout(resolve, 5));
    return find(scan(adapter), 'lead').crewCost;
  };
  const near = (crew, output, agents, availability) => {
    assert.deepEqual([crew.agents, crew.availability], [agents, availability]);
    assert.ok(Math.abs(crew.usd - usd(output)) < 1e-9, `${crew.usd} for ${output} tokens`);
  };

  waitingLead('lead', ['r1']);
  waitingLead('single', []);
  const flat = path.join(crewDir('lead'), 'agent-flat.jsonl');
  write(flat, side([user(9000, 'go'), spent(1_000_000)]));
  const files = ['a', 'b'].map(id => helper('lead', 'r1', id, [user(9000, 'go'), spent(2_000_000)]));
  const adapter = adapterFor();
  let sessions = scan(adapter);
  near(find(sessions, 'lead').crewCost, 5_000_000, 3, 'observed');
  assert.equal(find(sessions, 'single').crewCost, null);
  assert.equal(find(sessions, 'subagent-a').crewCost, null);

  // Two finish and leave the list; the third goes on.
  for (const file of [flat, files[0]]) fs.utimesSync(file, (now - 10 * MIN) / 1000, (now - 10 * MIN) / 1000);
  append(files[1], side([spent(3_000_000, 500)]));
  sessions = scan(adapter);
  assert.deepEqual([find(sessions, 'subagent-a'), find(sessions, 'subagent-flat')], [undefined, undefined]);
  near(find(sessions, 'lead').crewCost, 8_000_000, 3, 'observed');
  assert.equal(adapter.readingHelpers, false, 'nothing is read twice');

  // A new server never saw the two at work: partial, then read back.
  const restarted = adapterFor();
  near(find(scan(restarted), 'lead').crewCost, 5_000_000, 1, 'partial');
  near(await settled(restarted), 8_000_000, 3, 'observed');

  // One that cannot be read leaves the sum partial, and is not tried again.
  fs.chmodSync(files[0], 0);
  const denied = adapterFor();
  scan(denied);
  if (process.getuid?.() !== 0) {
    near(await settled(denied), 6_000_000, 2, 'partial');
    assert.equal(denied.readingHelpers, false);
  }
  fs.chmodSync(files[0], 0o600);
});

test('Hobotnica delegates count per lead, by batch and latest run', { skip: !nodeSqlite?.DatabaseSync && 'node:sqlite unavailable' }, () => {
  const dbPath = path.join(home, 'hobotnica', 'userdata', 'statev2.sqlite');
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new nodeSqlite.DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT PRIMARY KEY, deleted_at TEXT, payload_json TEXT NOT NULL);
    CREATE INDEX threads_root ON orchestration_v2_projection_threads (
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.lineage.rootThreadId') END);
    CREATE TABLE orchestration_v2_projection_runs (run_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, ordinal INTEGER NOT NULL,
      provider TEXT, status TEXT NOT NULL, requested_at TEXT NOT NULL, completed_at TEXT, payload_json TEXT NOT NULL);
    CREATE TABLE orchestration_v2_projection_run_attempts (attempt_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, run_id TEXT NOT NULL,
      attempt_ordinal INTEGER NOT NULL, provider TEXT NOT NULL, payload_json TEXT NOT NULL);
  `);
  let runs = 0;
  const thread = (id, lineage) => db.prepare('INSERT INTO orchestration_v2_projection_threads VALUES (?, NULL, ?)').run(id, JSON.stringify({ lineage }));
  const run = (threadId, status, from, to) => {
    const id = `run-${++runs}`;
    db.prepare('INSERT INTO orchestration_v2_projection_runs VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(id, threadId, runs, 'claudeAgent', status, iso(from), to == null ? null : iso(to), '{}');
    db.prepare('INSERT INTO orchestration_v2_projection_run_attempts VALUES (?, ?, ?, 1, ?, ?)')
      .run(`try-${id}`, threadId, id, 'claudeAgent', JSON.stringify({ nativeThreadId: `native-${threadId}` }));
  };
  const child = (id, parentThreadId = 'lead', relationshipToParent = 'subagent') => thread(id, { parentThreadId, rootThreadId: 'lead', relationshipToParent });
  thread('lead', { rootThreadId: 'lead' });
  run('lead', 'running', 60 * MIN);
  child('yesterday'); run('yesterday', 'completed', 50 * MIN, 45 * MIN);
  child('first'); run('first', 'completed', 20 * MIN, 12 * MIN);
  child('broken'); run('broken', 'failed', 20 * MIN, 15 * MIN);
  child('retried'); run('retried', 'failed', 19 * MIN, 18 * MIN); run('retried', 'completed', 17 * MIN, 13 * MIN);
  child('dropped'); run('dropped', 'cancelled', 19 * MIN, 18 * MIN);
  child('next'); run('next', 'running', 11 * MIN);
  child('fork', 'lead', 'fork'); run('fork', 'running', 10 * MIN);
  child('nested', 'next'); run('nested', 'queued', 5 * MIN);
  db.close();
  clearT3Cache();

  const expected = { started: 4, done: 2, failed: 1, phase: null, source: 'hobotnica' };
  const delegates = readT3ActiveDelegates();
  assert.equal(delegates.get('native-lead').count, 1);
  assert.deepEqual(delegates.get('native-lead').crewProgress, expected);
  assert.deepEqual(delegates.get('native-next').crewProgress, { ...expected, started: 1, done: 0, failed: 0 });

  // The lead's own session carries it, and Hobotnica's push feed keeps it.
  write(leadFile('native-lead'), [user(9000, 'go'), said(8000, 'end_turn', [text('Delegated.')])]);
  const sessions = scan();
  assert.deepEqual(find(sessions, 'native-lead').crewProgress, expected);
  const store = new HobotnicaPushStore({ now: () => now });
  store.ingest({
    protocol: 'hobotnica-telemetry.v1', type: 'snapshot', instanceId: 'dev', bootId: 'b', seq: 1, mode: 'dev',
    snapshotId: 's', chunkIndex: 0, totalChunks: 1, serverTimeMs: now,
    agents: [{
      key: 'k', subagentId: 's', owningThreadId: 'lead', origin: 'root', role: 'engineer', title: 'Lead', providerDriver: 'claudeAgent',
      nativeSessionId: 'native-lead', cwd: project, turnState: 'awaiting_input', phase: 'idle', workingSet: [], pendingActions: [],
      startedAtMs: now - 9000, updatedAtMs: now,
    }],
  });
  const crewCost = { usd: 2, agents: 3, availability: 'observed' };
  const pushed = find(store.fold(sessions.map(session => ({ ...session, workflowPhase: 'Review', crewCost })), now), 'native-lead');
  assert.equal(pushed.signalSource, 'push');
  assert.deepEqual([pushed.crewProgress, pushed.workflowPhase, pushed.crewCost], [expected, 'Review', crewCost]);
});

test('first scan, growth and prompt-only helpers never overstate crew coverage', () => {
  const spent = id => {
    const row = said(1000, 'end_turn', [text('Done')]);
    Object.assign(row.message, { id, usage: { input_tokens: 0, output_tokens: 1_000_000 } });
    return row;
  };
  const { estimateCost } = require('../../claudeville/adapters/sessionPresentation');
  const price = estimateCost({ output: 1_000_000 }, 'claude-opus-5-6', 'claude').usd;
  const total = totalCostUSD => ({ type: 'cost-state', totalCostUSD });
  write(leadFile('lead'), [spent('lead'), total(price)]);
  const file = helper('lead', 'run', 'a', [spent('a')]);
  const adapter = adapterFor();
  const lead = () => find(scan(adapter), 'lead');
  assert.equal(lead().cost.availability, 'partial');
  append(leadFile('lead'), [total(2 * price)]);
  assert.equal(lead().cost.includesSubagents, true);
  append(file, side([spent('b')]));
  assert.equal(lead().cost.includesSubagents, undefined);
  helper('lead', 'run', 'no-usage', [user(500, 'Waiting')]);
  assert.deepEqual(lead().crewCost, { agents: 1, usd: 2 * price, availability: 'partial' });
});

test('nested helper watches and stop evidence use the root directory even when the child sorts first', () => {
  waitingLead('lead', []);
  const child = path.join(crewDir('lead'), 'agent-aaa.jsonl');
  const parent = path.join(crewDir('lead'), 'agent-zzz.jsonl');
  write(child, side(midCall(5000)), 5000);
  write(child.replace('.jsonl', '.meta.json'), [{ parentAgentId: 'zzz' }]);
  write(parent, side([
    result(6000, 'launch', {}, { isAsync: true, agentId: 'aaa' }),
    said(3000, 'tool_use', [call('stop', 'TaskStop', { task_id: 'aaa' })]),
    result(2000, 'stop'),
  ]));
  const adapter = adapterFor();
  const nested = find(scan(adapter), 'subagent-aaa');
  assert.equal(nested.parentSessionId, 'subagent-zzz');
  assert.equal(nested.turnState, 'awaiting_input');
  const paths = adapter.getWatchPaths({ sessions: [nested] });
  assert.ok(paths.some(item => item.path === child && item.type === 'file'));
});

test('background work handles all results and only a successful stop ends a target', () => {
  const file = leadFile('lead');
  write(file, [
    said(9000, 'tool_use', [call('m', 'Monitor'), call('b', 'Bash')]),
    user(8000, [
      { type: 'tool_result', tool_use_id: 'b', toolUseResult: { backgroundTaskId: 'running' } },
      { type: 'tool_result', tool_use_id: 'm', is_error: true },
    ]),
    said(7000, 'tool_use', [call('fail', 'TaskStop', { task_id: 'running' })]),
    result(6000, 'fail', { is_error: true }),
  ]);
  const adapter = adapterFor();
  assert.deepEqual(find(scan(adapter), 'lead').backgroundPending?.kinds, ['bash']);
  append(file, [said(5000, 'tool_use', [call('ok', 'TaskStop', { task_id: 'running' })]), result(4000, 'ok')]);
  assert.equal(find(scan(adapter), 'lead').backgroundPending, null);
});

test('shells and monitors do not outlive a dead or resumed host', () => {
  for (const [pid, id] of [[51, 'dead'], [52, 'resumed'], [53, 'live']]) {
    write(leadFile(id), [
      user(50_000, 'Run'),
      said(40_000, 'tool_use', [call('m', 'Monitor'), call('b', 'Bash')]),
      result(35_000, 'b', {}, { backgroundTaskId: 'shell' }),
    ]);
    register(pid, id, { startedAt: now - (id === 'resumed' ? 10_000 : 60_000), statusUpdatedAt: now - 5000 });
  }
  const sessions = scan(adapterFor({ 51: { dead: true }, 52: { start: '52' }, 53: { start: '53' } }));
  assert.equal(find(sessions, 'dead').backgroundPending, null);
  assert.equal(find(sessions, 'resumed').backgroundPending, null);
  assert.equal(find(sessions, 'live').backgroundPending.count, 2);
});

test('quiet workflow trees reuse listings and file stats while new names invalidate them', async t => {
  waitingLead('lead', []);
  const quiet = helper('lead', 'r', 'quiet', midCall(60 * MIN), { ago: 60 * MIN });
  const adapter = adapterFor();
  scan(adapter);
  const deadline = Date.now() + 5_000;
  while (adapter.readingHelpers) {
    assert.ok(Date.now() < deadline, 'timed out waiting for adapter.readingHelpers to settle');
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  const reads = t.mock.method(fs, 'readdirSync');
  const stats = t.mock.method(fs, 'statSync');
  scan(adapter);
  assert.ok(!reads.mock.calls.some(call => String(call.arguments[0]).startsWith(crewDir('lead'))));
  assert.ok(!stats.mock.calls.some(call => call.arguments[0] === quiet));
  helper('lead', 'r', 'new', midCall(500));
  assert.ok(find(scan(adapter), 'subagent-new'));
});

test('Claude prioritizes questions and plan reviews, then retires calls on a newer response', () => {
  const { claudeTranscript } = require('../../claudeville/adapters/claude');
  const file = leadFile('lead');
  const message = (id, blocks) => {
    const row = said(5000, 'tool_use', blocks);
    row.message.id = id;
    return row;
  };
  write(file, [
    user(8000, 'Go'),
    message('one', [call('run', 'Bash')]),
    message('one', [call('ask', 'AskUserQuestion'), call('plan', 'ExitPlanMode')]),
  ]);
  const turn = () => claudeTranscript.turnState(file);
  assert.equal(turn().waitReason, 'question');
  append(file, [result(4000, 'ask')]);
  assert.equal(turn().waitReason, 'plan_review');
  append(file, [result(3000, 'plan')]);
  assert.equal(turn().pendingTool, 'Bash');
  append(file, [message('two', [call('new', 'Read')])]);
  assert.equal(turn().pendingTool, 'Read');
  append(file, [result(1000, 'new')]);
  assert.equal(turn().turnState, 'working');
});

test('Claude terminal reasons survive local slash commands', () => {
  for (const reason of ['refusal', 'stop_sequence']) {
    write(leadFile(reason), [
      user(9000, 'Go'), said(8000, reason, [text('Finished')]),
      user(7000, '/effort high'), user(6000, '<command-name>/model</command-name>'),
      user(5000, [text('<command-name>/compact</command-name>')]), user(4000, '<local-command-stdout>Compacted</local-command-stdout>'),
    ]);
  }
  const sessions = scan();
  assert.equal(sessions.length, 2);
  for (const session of sessions) {
    assert.equal(session.turnState, 'awaiting_input');
    assert.equal(session.turnStartedAt, now - 9000);
    assert.equal(session.awaitingSince, now - 8000);
  }
});

test('Claude tool history pairs parallel results, including exact zero, and omits unreported outcomes', () => {
  const { claudeTranscript } = require('../../claudeville/adapters/claude');
  const file = leadFile('lead');
  write(file, [
    said(5000, 'tool_use', [call('one', 'Bash'), call('two', 'Read'), call('three', 'Bash')]),
    result(5000, 'two', { is_error: false }),
    result(3766, 'one', { is_error: true, content: 'Exit code 17' }),
    result(2000, 'three', { is_error: false }, { backgroundTaskId: 'bg' }),
  ]);
  assert.deepEqual(claudeTranscript.toolHistory(file).map(row => [row.toolExitCode, row.durationMs]),
    [[17, 1234], [0, 0], [undefined, undefined]]);
});

test('task dialogue survives non-assistant rows and a failed update restores the checklist', () => {
  const { claudeTranscript } = require('../../claudeville/adapters/claude');
  const file = leadFile('lead');
  write(file, [
    said(9000, 'tool_use', [call('create', 'TaskCreate', { subject: 'Test it', description: 'Implementation notes' })]),
    result(8000, 'create', {}, { task: { id: '1' } }),
    ...Array(50).fill({ type: 'progress' }),
  ]);
  assert.equal(claudeTranscript.summary(file).dialogue.source, 'claude.task.subject');
  append(file, [said(3000, 'tool_use', [call('update', 'TaskUpdate', { taskId: '1', status: 'completed', activeForm: 'Testing' })])]);
  assert.equal(claudeTranscript.summary(file).dialogue.source, 'claude.task.activeform');
  assert.equal(claudeTranscript.projection(file).todos[0].status, 'completed');
  append(file, [result(2000, 'update', { is_error: true })]);
  assert.equal(claudeTranscript.projection(file).todos[0].status, 'pending');
});

test('narration redacts a token across the projection cut and preserves attribution', () => {
  const { claudeTranscript } = require('../../claudeville/adapters/claude');
  const file = leadFile('lead');
  write(file, [said(1000, 'end_turn', [text('A '.repeat(95) + 'sk-' + 'x'.repeat(32))])]);
  const summary = claudeTranscript.summary(file);
  assert.equal(summary.dialogue.redacted, true);
  assert.doesNotMatch(summary.dialogue.full, /sk-x/);
  append(file, [said(500, 'end_turn', [text('x'.repeat(10_000))])]);
  assert.doesNotMatch(claudeTranscript.summary(file).lastMessage || '', /xxxx/);
});

test('Haiku 5.5 prices the whole request above 100k once, including repeated usage and long writes', () => {
  const { claudeTranscript } = require('../../claudeville/adapters/claude');
  const file = leadFile('lead');
  const usage = (id, values) => {
    const row = said(1000, 'end_turn', []);
    Object.assign(row.message, { id, model: 'claude-haiku-5-5', usage: values });
    return row;
  };
  write(file, [
    usage('short', { input_tokens: 100_000, output_tokens: 10 }),
    usage('long', { input_tokens: 99_900, cache_read_input_tokens: 100, output_tokens: 10 }),
    usage('long', { cache_creation_input_tokens: 10, cache_creation: { ephemeral_1h_input_tokens: 4 } }),
  ]);
  const expected = (100_000 * 0.1 + 10 * 0.5 + 99_900 * 0.5 + 100 * 0.05 + 10 * 2.5 + 6 * 0.625 + 4) / 1e6;
  assert.ok(Math.abs(claudeTranscript.projection(file).estimatedCost - expected) < 1e-10);
});

test('Claude history distinguishes reported exits from flags and exact-fit details from clipped prefixes', () => {
  const { claudeTranscript } = require('../../claudeville/adapters/claude');
  const file = leadFile('flags');
  const prefix = 'a'.repeat(80);
  write(file, [
    said(5000, 'tool_use', [
      call('read', 'Read', { file_path: prefix }), call('edit', 'Edit', { file_path: prefix + 'b' }),
      call('guard', 'Bash', { command: 'blocked' }), call('exit', 'Bash', { command: 'check' }),
    ]),
    result(4000, 'read', { is_error: true, content: 'Missing file' }),
    result(3000, 'edit', { is_error: true, content: 'No match' }),
    result(2000, 'guard', { is_error: true, content: 'Permission denied' }),
    result(1000, 'exit', { is_error: true, content: 'Exit code 1' }),
  ]);
  const history = claudeTranscript.toolHistory(file);
  assert.deepEqual(history.map(row => [row.toolExitCode, row.exitCodeSource, row.durationMs]), [
    [undefined, 'flag', 1000], [undefined, 'flag', 2000], [undefined, 'flag', 3000], [1, 'exit', 4000],
  ]);
  assert.deepEqual(history.slice(0, 2).map(row => [row.detail, row.detailTruncated]), [[prefix, undefined], [prefix, true]]);
});

test('delayed completed calls keep outcomes without retiring a newer question or its siblings', () => {
  const { claudeTranscript } = require('../../claudeville/adapters/claude');
  const file = leadFile('delayed');
  const message = (ago, id, ...blocks) => {
    const row = said(ago, 'tool_use', blocks);
    row.message.id = id;
    return row;
  };
  const old = message(8000, 'old', call('shell', 'Bash', { command: 'test' }));
  write(file, [
    user(9000, 'Go'),
    { type: 'call-started', timestamp: iso(8000), toolUseId: 'shell', name: 'Bash' },
    result(6500, 'shell', { is_error: true, content: 'Exit code 7' }),
    result(6000, 'early', { is_error: false }),
    message(5000, 'live', call('ask', 'AskUserQuestion')),
  ]);
  const turn = () => claudeTranscript.turnState(file);
  assert.equal(turn().waitReason, 'question');
  append(file, [old, message(7500, 'old', call('early', 'Read'))]);
  assert.equal(turn().waitReason, 'question');
  assert.deepEqual(claudeTranscript.toolHistory(file).slice(-2).map(row => [row.toolExitCode, row.durationMs]), [[7, 1500], [0, 1500]]);
  assert.equal(claudeTranscript.toolResults(file, 'delayed')[0].completedAt, now - 6000);
  append(file, [old, message(4000, 'live', call('sibling', 'Read'))]);
  assert.equal(turn().waitReason, 'question');
  assert.equal(claudeTranscript.toolHistory(file).find(row => row.tool === 'Bash').toolExitCode, 7);
  append(file, [result(3000, 'ask'), result(2000, 'sibling')]);
  assert.equal(turn().turnState, 'working');
});

test('batched Claude launches and interruptions never publish a completion for a live or cancelled tool', () => {
  const { claudeTranscript } = require('../../claudeville/adapters/claude');
  const file = leadFile('batch');
  const block = (id, toolUseResult) => ({ type: 'tool_result', tool_use_id: id, is_error: false, toolUseResult });
  write(file, [
    said(5000, 'tool_use', [call('bg', 'Bash'), call('agent', 'Agent'), call('cancel', 'Bash'), call('done', 'Bash')]),
    user(4000, [
      block('bg', { backgroundTaskId: 'running' }), block('agent', { isAsync: true }),
      block('cancel', { interrupted: true }), block('done'),
    ]),
    user(2000, [block('async'), block('stopped')], { toolUseResult: [{ isAsync: true }, { interrupted: true }] }),
    said(3000, 'tool_use', [call('async', 'Agent'), call('stopped', 'Bash')]),
  ]);
  const history = claudeTranscript.toolHistory(file);
  assert.deepEqual(history.map(row => row.durationMs), [undefined, undefined, undefined, 1000, undefined, undefined]);
  assert.deepEqual(history.map(row => row.toolExitCode), [undefined, undefined, undefined, 0, undefined, undefined]);
  assert.deepEqual(claudeTranscript.toolResults(file, 'batch').map(row => row.id), ['claude:batch:done']);
});

test('Claude task updates replay only changed fields across failed and out-of-order results', () => {
  const { claudeTranscript } = require('../../claudeville/adapters/claude');
  const file = leadFile('updates');
  const update = (id, patch) => call(id, 'TaskUpdate', { taskId: '1', ...patch });
  const todos = () => claudeTranscript.projection(file).todos.map(row => [row.subject, row.status]);
  write(file, [
    said(9000, 'tool_use', [call('create', 'TaskCreate', { subject: 'First' })]),
    result(8000, 'create', {}, { task: { id: '1' } }),
    said(7000, 'tool_use', [update('finish', { status: 'completed' }), update('rename', { subject: 'Second' })]),
  ]);
  assert.deepEqual(todos(), [['Second', 'completed']]);
  append(file, [result(6000, 'finish', { is_error: true })]);
  assert.deepEqual(todos(), [['Second', 'pending']]);
  append(file, [
    result(5000, 'rename'), said(4000, 'tool_use', [
      update('old', { subject: 'Third', status: 'completed' }), update('new', { subject: 'Fourth' }),
    ]),
    result(3000, 'new'),
  ]);
  assert.deepEqual(todos(), [['Fourth', 'completed']]);
  append(file, [result(2000, 'old', {}, { success: false })]);
  assert.deepEqual(todos(), [['Fourth', 'pending']]);
  append(file, [said(1000, 'tool_use', [update('remove', { status: 'deleted' })])]);
  assert.deepEqual(todos(), []);
  append(file, [result(500, 'remove', { is_error: true })]);
  assert.deepEqual(todos(), [['Fourth', 'pending']]);
});

test('local command output restores the previous turn across appends while a model command opens a turn', () => {
  const { claudeTranscript } = require('../../claudeville/adapters/claude');
  const file = leadFile('command');
  const command = name => user(6000, [text(`<command-name>/${name}</command-name>`)]);
  write(file, [
    user(9000, 'Go'), said(8000, 'end_turn', [text('Finished')]),
    { type: 'system', subtype: 'turn_duration', durationMs: 1000 },
  ]);
  const turn = () => claudeTranscript.turnState(file);
  const closed = turn();
  for (const [index, name] of ['context', 'cost', 'mcp', 'color'].entries()) {
    append(file, [command(name)]);
    assert.equal(turn().turnStartedAt, now - 6000);
    append(file, [user(5000, index % 2 ? [text('<local-command-stderr>Error')] : '<local-command-stdout>OK')]);
    assert.deepEqual(turn(), closed);
    assert.equal(claudeTranscript.projection(file).lastTurnDurationMs, 1000);
    assert.equal(claudeTranscript.finalMessage(file).text, 'Finished');
  }
  append(file, [command('review'), said(3000, 'tool_use', [call('ask', 'AskUserQuestion')])]);
  assert.equal(turn().waitReason, 'question');
  append(file, [command('custom-local'), user(2000, '<local-command-stdout>Done')]);
  assert.equal(turn().waitReason, 'question');
  assert.equal(turn().turnStartedAt, now - 6000);
});

test('space-less Claude narration keeps a bounded excerpt without splitting a surrogate pair', () => {
  const { claudeTranscript } = require('../../claudeville/adapters/claude');
  const file = leadFile('narration');
  const prose = '今日は'.repeat(66) + '🚀' + '继续检查'.repeat(800);
  write(file, [said(1000, 'end_turn', [text(prose)])]);
  assert.equal(claudeTranscript.summary(file).dialogue.full, '今日は'.repeat(66) + '…');
});

test('Claude folds corrected contributions into their current model and tracks missing counters', () => {
  const { claudeTranscript } = require('../../claudeville/adapters/claude');
  const file = leadFile('fold');
  const usage = (id, model, values) => ({
    type: 'assistant', message: { id, role: 'assistant', model, usage: values, content: [] },
  });
  const read = () => claudeTranscript.tokenUsage(file);
  write(file, [usage('a', 'glm-5.4', {})]);
  assert.equal(read().availability, 'unavailable');
  append(file, [usage('a', 'glm-5.4', { input_tokens: 0 })]);
  assert.equal(read().availability, 'partial');
  append(file, [usage('a', 'glm-5.4', { output_tokens: 0 })]);
  assert.equal(read().availability, 'observed');
  append(file, [
    usage('b', 'glm-5.4', { input_tokens: 40, output_tokens: 5 }),
    usage('c', 'glm-5.1', { input_tokens: 10, output_tokens: 3 }),
  ]);
  const correction = JSON.stringify(usage('b', 'glm-5.1', { output_tokens: 7 }));
  fs.appendFileSync(file, correction);
  const view = read();
  assert.deepEqual([view.turnCount, view.byModel['glm-5.4'].input, view.byModel['glm-5.1'].input,
    view.byModel['glm-5.1'].output], [3, 0, 50, 10]);
  fs.appendFileSync(file, '\n');
  assert.deepEqual(read(), view);
});

test('a failed crew read leaves unrelated crews visible and cyclic links cannot escape the lead', t => {
  for (const id of ['bad', 'good']) waitingLead(id, []);
  for (const [id, parentAgentId] of [['a', 'b'], ['b', 'a'], ['self', 'self']]) {
    const file = path.join(crewDir('good'), 'agent-' + id + '.jsonl');
    write(file, side(midCall(500)));
    write(file.replace('.jsonl', '.meta.json'), [{ parentAgentId }]);
  }
  write(path.join(crewDir('bad'), 'agent-broken.jsonl'), side(midCall(500)));
  const adapter = adapterFor();
  const note = adapter.noteCrew.bind(adapter);
  t.mock.method(adapter, 'noteCrew', (id, file) => {
    if (id === 'bad') throw Object.assign(new Error('crew unavailable'), { code: 'EIO' });
    note(id, file);
  });
  const { observeReads } = require('../../claudeville/adapters/shared');
  const result = observeReads(() => scan(adapter));
  assert.ok([...result.failedPaths.values()].includes('EIO'));
  assert.equal(find(result.value, 'subagent-self').parentSessionId, 'good');
  assert.ok(['a', 'b'].some(id => find(result.value, 'subagent-' + id).parentSessionId === 'good'));
});

test('same-size workflow and quiet helper replacements discard old progress and spend', async () => {
  waitingLead('replaced', ['run']);
  const journal = journalFile('replaced', 'run');
  write(journal, [started('a', 'First')]);
  const spent = count => ({
    type: 'assistant', message: { role: 'assistant', model: 'claude-opus-5-6', usage: { input_tokens: 0, output_tokens: count } },
  });
  const file = helper('replaced', 'run', 'a', [spent(1000)], { ago: 10 * MIN });
  const adapter = adapterFor();
  const lead = () => find(scan(adapter), 'replaced');
  const settle = async () => {
    for (let i = 0; adapter.readingHelpers && i < 500; i++) await new Promise(resolve => setTimeout(resolve, 5));
    assert.equal(adapter.readingHelpers, false);
    return lead();
  };
  assert.equal(lead().crewProgress.phase, 'First');
  const first = await settle();
  assert.ok(first.crewCost.usd > 0);
  write(journal + '.new', [started('a', 'Other')]);
  fs.renameSync(journal + '.new', journal);
  write(file + '.new', side([spent(2000)]), 10 * MIN);
  fs.renameSync(file + '.new', file);
  assert.equal(lead().crewProgress.phase, 'Other');
  assert.equal((await settle()).crewCost.usd, first.crewCost.usd * 2);
});

test('symlinked Claude roots support registry reads, per-file links stay excluded, and adapters restart', t => {
  const root = path.join(home, '.claude');
  const real = path.join(home, 'real-config');
  fs.renameSync(root, real);
  fs.symlinkSync(real, root, 'dir');
  const modulePath = require.resolve('../../claudeville/adapters/claude');
  const previous = require.cache[modulePath];
  delete require.cache[modulePath];
  t.after(() => { require.cache[modulePath] = previous; });
  const { ClaudeAdapter: Fresh } = require(modulePath);
  const adapter = new Fresh({ readProcess: pid => ({ start: String(pid) }) });
  register(101, 'valid');
  register(102, 'linked');
  const file = path.join(root, 'sessions', '102.json');
  fs.renameSync(file, file + '.other');
  fs.symlinkSync(file + '.other', file);
  scan(adapter);
  assert.equal(adapter.homeDir, fs.realpathSync(real));
  assert.ok(adapter.registry.has('valid'));
  assert.equal(adapter.registry.has('linked'), false);
  adapter.crews.set('crew', {});
  adapter.helperSpend.set('helper', {});
  adapter.crewCosts.set('cost', {});
  adapter.shutdown();
  assert.equal(adapter.crews.size + adapter.helperSpend.size + adapter.crewCosts.size, 0);
  const fresh = new Fresh();
  assert.equal(fresh.isAvailable(), true);
  fresh.shutdown();
});
