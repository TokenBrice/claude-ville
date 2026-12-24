// One table: every registered adapter by every lifecycle state. A cell is either
// a small synthetic log in that provider's format, or 'unsupported: <why>' when
// the log records nothing for the state. A rule fixed in one adapter shows up
// here as a gap in the others.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { makeTempDir } from './support/tmp.mjs';
import './support/adapter-fixture-env.cjs';

// Adapters resolve their data folders once, when they are loaded.
const home = makeTempDir('cv-conformance-');
process.env.HOME = process.env.USERPROFILE = home;
process.env.CLAUDEVILLE_DISABLE_GIT_ENRICHMENT = '1';
process.env.CLAUDEVILLE_DEEPSEEK_STATE_DIR = path.join(home, 'deepseek');
process.env.CLAUDEVILLE_GLM_STATE_DIR = path.join(home, 'glm');
for (const key of ['CLAUDEVILLE_OPENCODE_DB', 'CLAUDEVILLE_OPENCODE_STATE_DIR', 'CLAUDEVILLE_ANTIGRAVITY_DIR']) delete process.env[key];
test.after(() => fs.rmSync(home, { recursive: true, force: true }));

const require = createRequire(import.meta.url);
const load = (file, name) => new (require(`../../claudeville/adapters/${file}.js`)[name])();

const STATES = ['working', 'tool', 'question', 'approval', 'error', 'closed'];
const EXPECTED = {
  working: { turnState: 'working', waitReason: null, errored: false },
  tool: { turnState: 'tool_pending', waitReason: null, errored: false },
  question: { turnState: 'tool_pending', waitReason: 'question', errored: false },
  approval: { turnState: 'tool_pending', waitReason: 'approval', errored: false },
  error: { turnState: 'awaiting_input', waitReason: null, errored: true },
  closed: { turnState: 'awaiting_input', waitReason: null, errored: false },
};

const AT = Date.now() - 20_000;
const iso = (offset = 0) => new Date(AT + offset).toISOString();
const uuid = index => `00000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`;
const jsonl = records => `${records.map(record => JSON.stringify(record)).join('\n')}\n`;
function write(relative, content) {
  const file = path.join(home, relative);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

// ─── Claude Code transcript records (also what a GLM thread writes) ───

const claudeUser = id => ({ type: 'user', uuid: 'u', timestamp: iso(), sessionId: id, cwd: '/srv/app', message: { role: 'user', content: 'Go.' } });
const claudeReply = (id, content, stop_reason, extra = {}) => ({
  type: 'assistant', uuid: 'a', timestamp: iso(1000), sessionId: id, cwd: '/srv/app', ...extra,
  message: { role: 'assistant', model: 'claude-opus-5-5', stop_reason, content, usage: { input_tokens: 1, output_tokens: 1 } },
});
const claudeCall = (id, name, input = {}) => claudeReply(id, [{ type: 'tool_use', id: 't1', name, input }], 'tool_use');
const say = [{ type: 'text', text: 'Done.' }];

const claudeCells = {
  working: id => [claudeCall(id, 'Bash'), { ...claudeUser(id), uuid: 'r', timestamp: iso(2000), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }] } }],
  tool: id => [claudeCall(id, 'Bash', { command: 'sleep 60' })],
  question: id => [claudeCall(id, 'AskUserQuestion', { questions: [{ question: 'Which one?' }] })],
  approval: 'unsupported: a permission prompt is reported by the opt-in hook, not the transcript',
  error: id => [claudeReply(id, say, 'stop_sequence', { isApiErrorMessage: true, error: 'server_error', apiErrorStatus: 500 })],
  closed: id => [claudeReply(id, say, 'end_turn')],
};

// ─── Codex ───

const codexEvent = payload => ({ timestamp: iso(1000), type: 'event_msg', payload });
const codexCall = name => ({ timestamp: iso(1000), type: 'response_item', payload: { type: 'function_call', name, arguments: '{}', call_id: 'c1' } });
const codexCells = {
  working: [],
  tool: [codexCall('exec_command')],
  question: [codexCall('request_user_input')],
  approval: 'unsupported: approvals are reported by the opt-in hook, not the rollout',
  error: [codexEvent({ type: 'task_complete', error: { codex_error_info: 'server_overloaded' } })],
  closed: [codexEvent({ type: 'task_complete', last_agent_message: 'Done.' })],
};

// ─── Gemini CLI (.jsonl record log, CLI 0.70) ───

const geminiReply = extra => ({ id: 'g1', timestamp: iso(1000), type: 'gemini', content: '', model: 'gemini-2.5-flash', ...extra });
const geminiCall = (name, status = 'scheduled') => geminiReply({ toolCalls: [{ id: 't1', name, args: {}, status, timestamp: iso(1000) }] });
const geminiCells = {
  working: [],
  tool: [geminiCall('run_shell_command')],
  question: [geminiCall('ask_user')],
  approval: 'unsupported: a call is written as scheduled until it finishes; the prompt itself is not recorded',
  error: 'unsupported: API errors are shown on screen and never written to the chat file',
  // The CLI writes no end marker after a plain reply; a declined call is the
  // one recorded handover.
  closed: [geminiCall('run_shell_command', 'cancelled')],
};

// ─── Oh My Pi ───

const ompReply = (content, extra = {}) => ({ type: 'message', id: 'a1', timestamp: iso(1000), message: { role: 'assistant', content, ...extra } });
const ompCall = name => ompReply([{ type: 'toolCall', id: 't1', name, arguments: {} }], { stopReason: 'toolUse' });
const ompCells = {
  working: [],
  tool: [ompCall('bash')],
  question: [ompCall('ask')],
  approval: 'unsupported: sessions run without permission prompts',
  error: [ompReply([], { stopReason: 'error', errorMessage: 'overloaded', errorStatus: 529 })],
  closed: [ompReply(say, { stopReason: 'stop' })],
};

// ─── OpenCode (parts after the user prompt, and the reply's own data) ───

const openTool = tool => ({ parts: [{ type: 'tool', tool, callID: 't1', state: { status: 'running', input: {} } }] });
const openCodeCells = {
  working: { parts: [] },
  tool: openTool('bash'),
  question: openTool('question'),
  approval: 'unsupported: permission requests are not stored in the database',
  error: { parts: [], data: { error: { name: 'APIError', data: { statusCode: 529 } } } },
  closed: { parts: [{ type: 'text', text: 'Done.' }, { type: 'step-finish', reason: 'stop' }] },
};

// ─── Grok (updates.jsonl; events.jsonl for prompts and turn outcomes) ───

const grokCall = title => ({ updates: [{ sessionUpdate: 'tool_call', toolCallId: 't1', title }] });
const grokEvent = (type, extra = {}) => ({ ts: iso(1000), type, ...extra });
const grokCells = {
  working: {},
  tool: grokCall('run_terminal_command'),
  question: grokCall('ask_user_question'),
  approval: { ...grokCall('web_fetch'), events: [grokEvent('permission_requested', { tool_name: 'web_fetch' })] },
  error: { events: [grokEvent('turn_ended', { outcome: 'error' })] },
  closed: { updates: [{ sessionUpdate: 'turn_completed', stop_reason: 'end_turn' }] },
};

// ─── Kimi Code ───

const kimiLoop = (event, offset = 1000) => ({ type: 'context.append_loop_event', event: { turnId: '0', ...event }, time: AT + offset });
const kimiCall = name => [kimiLoop({ type: 'tool.call', toolCallId: 't1', name, args: {} })];
const kimiCells = {
  working: [],
  tool: kimiCall('Bash'),
  question: kimiCall('AskUserQuestion'),
  approval: 'unsupported: the adapter reads no approval record',
  error: 'unsupported: the adapter reads no error record',
  closed: [kimiLoop({ type: 'content.part', part: { type: 'text', text: 'Done.' } }), kimiLoop({ type: 'step.end', finishReason: 'stop' }, 1001)],
};

// ─── Antigravity ───

const step = (index, type, extra) => ({ step_index: index, type, status: 'DONE', created_at: iso(index * 500), ...extra });
const antigravityCall = name => [step(1, 'PLANNER_RESPONSE', { source: 'MODEL', tool_calls: [{ name, args: {} }] })];
const antigravityCells = {
  working: [],
  tool: antigravityCall('run_command'),
  question: antigravityCall('ask_question'),
  approval: 'unsupported: the transcript records no approval prompt',
  error: [step(1, 'ERROR_MESSAGE', { error: 'HTTP 500' })],
  closed: [step(1, 'PLANNER_RESPONSE', { source: 'MODEL', content: 'Done.' })],
};

// ─── DeepSeek and GLM fleets (the MCP server's journal) ───

const finished = status => ({ status, error_kind: status === 'failed' ? 'api_error' : null });
const jobCells = {
  question: 'unsupported: headless agents cannot ask',
  approval: 'unsupported: headless agents are never prompted',
  working: {},
  error: finished('failed'),
  closed: finished('succeeded'),
};
const deepseekCells = { ...jobCells, tool: { transcript: [{ t_ms: 1000, type: 'model', turn: 1, finish: 'tool_calls', tools: ['Grep'] }] } };
const glmCells = { ...jobCells, tool: { transcript: id => [claudeUser(id), claudeCall(id, 'Bash', { command: 'sleep 60' })] } };

function writeJob(root, prefix, index, cell) {
  const state = STATES[index];
  const job = `${prefix}_mvt0aaaa_${String(index).padStart(8, '0')}`;
  const thread = `${prefix}th_mvt0aaaa_${String(index).padStart(8, '0')}`;
  const base = { job_id: job, session_id: thread, kind: 'ask', model: `${prefix === 'ds' ? 'deepseek' : 'glm'}-5.3-flash`, cwd: home, label: state };
  const owner_start = fs.existsSync('/proc/self/stat')
    ? fs.readFileSync('/proc/self/stat', 'utf8').split(') ')[1].split(' ')[19] : null;
  const events = [{ ts: AT, event: 'started', owner_pid: process.pid, owner_start, ...base }];
  if (cell.status) events.push({ ts: AT + 5000, event: 'finished', ...base, ...cell });
  fs.appendFileSync(path.join(root, 'journal.jsonl'), jsonl(events));
  return { job, thread };
}

// ─── One writer and one reader per provider ───

const each = (cells, writeCell) => STATES.forEach((state, index) => {
  if (typeof cells[state] !== 'string') writeCell(cells[state], index, state);
});
const rows = (adapter, idOf) => {
  const sessions = adapter.getActiveSessions(600_000);
  return (index) => sessions.find(session => session.sessionId === idOf(index));
};

const PROVIDERS = {
  claude: [claudeCells, () => {
    each(claudeCells, (records, index) => write(`.claude/projects/-srv-app/${uuid(index)}.jsonl`,
      jsonl([claudeUser(uuid(index)), ...records(uuid(index))])));
    return rows(load('claude', 'ClaudeAdapter'), uuid);
  }],
  codex: [codexCells, () => {
    const day = iso().slice(0, 10).split('-').join('/');
    each(codexCells, (records, index) => write(`.codex/sessions/${day}/rollout-${iso().slice(0, 19).replaceAll(':', '-')}-${uuid(index)}.jsonl`,
      jsonl([{ type: 'session_meta', payload: { id: uuid(index), cwd: '/srv/app', source: 'cli' } }, codexEvent({ type: 'task_started' }), ...records])));
    const sessions = load('codex', 'CodexAdapter').getActiveSessions(600_000);
    return index => sessions.find(session => session.sessionId.endsWith(uuid(index)));
  }],
  gemini: [geminiCells, () => {
    each(geminiCells, (records, index, state) => write(`.gemini/tmp/hash/chats/session-${state}.jsonl`, jsonl([
      { sessionId: state, projectHash: 'hash', startTime: iso() },
      { id: 'u1', timestamp: iso(), type: 'user', content: [{ text: 'Go.' }] },
      ...records,
    ])));
    return rows(load('gemini', 'GeminiAdapter'), index => `gemini-${STATES[index]}`);
  }],
  omp: [ompCells, () => {
    each(ompCells, (records, index) => write(`.omp/agent/sessions/app/${uuid(index)}.jsonl`, jsonl([
      { type: 'session', id: uuid(index), timestamp: iso(), cwd: '/srv/app' },
      { type: 'message', id: 'u1', timestamp: iso(), message: { role: 'user', content: 'Go.' } },
      ...records,
    ])));
    return rows(load('omp', 'OmpAdapter'), index => `omp-${uuid(index)}`);
  }],
  opencode: [openCodeCells, () => {
    write('.local/share/opencode/.keep', '');
    const db = new DatabaseSync(path.join(home, '.local/share/opencode/opencode.db'));
    db.exec(`
      CREATE TABLE project (id TEXT PRIMARY KEY, worktree TEXT);
      CREATE TABLE session (id TEXT PRIMARY KEY, project_id TEXT, parent_id TEXT, directory TEXT, title TEXT, version TEXT,
        agent TEXT, model TEXT, cost REAL, tokens_input INTEGER, tokens_output INTEGER, tokens_reasoning INTEGER,
        tokens_cache_read INTEGER, tokens_cache_write INTEGER, time_created INTEGER, time_updated INTEGER, time_archived INTEGER);
      CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT);
      CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT);
    `);
    each(openCodeCells, ({ parts, data }, index, state) => {
      db.prepare('INSERT INTO session (id, directory, time_created, time_updated) VALUES (?, ?, ?, ?)').run(state, '/srv/app', AT, AT + 1000);
      const message = db.prepare('INSERT INTO message VALUES (?, ?, ?, ?, ?)');
      const part = db.prepare('INSERT INTO part VALUES (?, ?, ?, ?, ?, ?)');
      message.run(`${state}-u`, state, AT, AT, JSON.stringify({ role: 'user' }));
      part.run(`${state}-p0`, `${state}-u`, state, AT, AT, JSON.stringify({ type: 'text', text: 'Go.' }));
      message.run(`${state}-a`, state, AT + 500, AT + 1000, JSON.stringify({ role: 'assistant', ...data }));
      parts.forEach((body, n) => part.run(`${state}-p${n + 1}`, `${state}-a`, state, AT + 1000 + n, AT + 1000 + n, JSON.stringify(body)));
    });
    db.close();
    return rows(load('opencode', 'OpenCodeAdapter'), index => `opencode-${STATES[index]}`);
  }],
  grok: [grokCells, () => {
    each(grokCells, ({ updates = [], events = [] }, index) => {
      const dir = `.grok/sessions/%2Fsrv%2Fapp/${uuid(index)}`;
      write(`${dir}/summary.json`, JSON.stringify({ info: { id: uuid(index), cwd: '/srv/app' }, updated_at: iso() }));
      write(`${dir}/updates.jsonl`, jsonl([{ sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'Go.' } }, ...updates]
        .map(update => ({ timestamp: Math.floor(AT / 1000), params: { update } }))));
      write(`${dir}/events.jsonl`, jsonl([grokEvent('turn_started'), ...events]));
    });
    return rows(load('grok', 'GrokAdapter'), index => `grok-${uuid(index)}`);
  }],
  kimi: [kimiCells, () => {
    each(kimiCells, (records, index, state) => {
      const dir = `.kimi-code/sessions/workspace/${state}`;
      write(`${dir}/agents/main/wire.jsonl`, jsonl([
        { type: 'context.append_message', message: { role: 'user', content: 'Go.' }, time: AT },
        kimiLoop({ type: 'step.begin', step: 0 }, 1),
        ...records,
      ]));
      write(`${dir}/state.json`, JSON.stringify({ workDir: '/srv/app', agents: { main: {} } }));
    });
    const adapter = load('kimi', 'KimiAdapter');
    const sessions = adapter.getActiveSessions(600_000);
    return index => sessions.find(session => session.sessionId.endsWith(STATES[index]));
  }],
  antigravity: [antigravityCells, () => {
    const root = path.join(home, '.gemini', 'antigravity-cli');
    each(antigravityCells, (records, index) => {
      write(`.gemini/antigravity-cli/brain/${uuid(index)}/.system_generated/logs/transcript.jsonl`,
        jsonl([step(0, 'USER_INPUT', { source: 'USER_EXPLICIT', content: '<USER_REQUEST>\nGo.\n</USER_REQUEST>' }), ...records]));
      fs.appendFileSync(path.join(root, 'history.jsonl'),
        jsonl([{ timestamp: AT, workspace: '/srv/app', conversationId: uuid(index), display: 'Go.' }]));
    });
    const { AntigravityAdapter } = require('../../claudeville/adapters/antigravity.js');
    return rows(new AntigravityAdapter({ rootDir: root, readLocks: () => '' }), index => `antigravity-${uuid(index)}`);
  }],
  deepseek: [deepseekCells, () => {
    fs.mkdirSync(path.join(home, 'deepseek'), { recursive: true });
    each(deepseekCells, (cell, index) => {
      const { job } = writeJob(path.join(home, 'deepseek'), 'ds', index, cell);
      if (cell.transcript) write(`deepseek/jobs/${job}/transcript.jsonl`, jsonl(cell.transcript));
    });
    const sessions = load('deepseek', 'DeepSeekAdapter').getActiveSessions(600_000);
    return index => sessions.find(session => session.agentName === STATES[index]);
  }],
  zai: [glmCells, () => {
    fs.mkdirSync(path.join(home, 'glm'), { recursive: true });
    each(glmCells, (cell, index) => {
      const { thread } = writeJob(path.join(home, 'glm'), 'glm', index, cell);
      if (!cell.transcript) return;
      const id = uuid(index);
      write(`glm/threads/${thread}.json`, JSON.stringify({ version: 1, thread_id: thread, claude_session: id, cwd: home }));
      write(`glm/threads/${thread}/home/projects/${home.replace(/[^a-zA-Z0-9]/g, '-')}/${id}.jsonl`, jsonl(cell.transcript(id)));
    });
    const sessions = load('glm', 'GlmAdapter').getActiveSessions(600_000);
    return index => sessions.find(session => session.agentName === STATES[index]);
  }],
};

test('every registered adapter has a column', () => {
  const { adapters } = require('../../claudeville/adapters/index.js');
  assert.deepEqual(Object.keys(PROVIDERS).sort(), adapters.map(adapter => adapter.provider).sort());
});

for (const [provider, [cells, setUp]] of Object.entries(PROVIDERS)) {
  test(`${provider} lifecycle states`, async (t) => {
    const row = setUp();
    for (const [index, state] of STATES.entries()) {
      const skip = typeof cells[state] === 'string' ? cells[state] : false;
      await t.test(state, { skip }, () => {
        const session = row(index);
        assert.ok(session, 'the session is listed');
        const { turnState, waitReason, apiError } = session;
        assert.deepEqual({ turnState, waitReason, errored: Boolean(apiError) }, EXPECTED[state]);
      });
    }
  });
}
