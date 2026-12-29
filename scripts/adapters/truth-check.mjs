#!/usr/bin/env node

// Compares what the adapters report with the logs they read, through a small
// parser of its own: a CLI that changes its format fails both in different ways.
// Local and read-only. Not part of CI, which has no real history to check.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { ratesForModel } from '../../claudeville/src/config/models.generated.js';

const HELP = `Usage: npm run truth:check -- [--hours=24]

Checks recent local sessions across all installed adapters. Compares usage,
cost and, where available, final turn state and parent links with local records.
Lists unknown record types and missing fields or columns for Claude, Codex, Gemini, Antigravity and GLM. Prints counts, session id prefixes and field names only.

Exit 0: everything compared agrees, or there was nothing to compare.
Exit 1: a session disagrees, or a field or column the adapters need is gone.`;

const MINUTE = 60_000;
// Room for the Claude adapter's own transcript cache (512 entries).
const MAX_FILES = 400;
const MAX_LISTED = 20;
const TOKEN_FIELDS = ['input', 'output', 'cacheRead', 'cacheCreate'];
const words = text => new Set(text.trim().split(/\s+/));

// Record types seen on 24 December 2026, read or knowingly ignored by the adapters.
const KNOWN = {
  claude: words(`user assistant attachment queue-operation cost-state call-started last-prompt custom-title ai-title
    agent-name agent-color mode permission-mode repl-mode session-owner tools-used pr-link derived-from atis-latch
    data-flow-records data-flow-incomplete api-request api-request-blob api-request-route api-request-shape
    file-history-snapshot file-history-delta system/compact_boundary system/stop_hook_summary system/turn_duration
    system/api_error system/informational system/away_summary system/local_command system/scheduled_task_fire
    block:text block:thinking block:tool_use block:tool_result block:image`),
  codex: words(`session_meta turn_context world_state compacted token_usage_record inter_agent_communication_metadata
    event_msg/task_started event_msg/task_complete event_msg/turn_complete event_msg/turn_aborted event_msg/token_count
    event_msg/item_completed event_msg/user_message event_msg/agent_reasoning event_msg/thread_settings_applied
    event_msg/thread_goal_updated response_item/message response_item/agent_message response_item/reasoning
    response_item/function_call response_item/function_call_output response_item/custom_tool_call
    response_item/custom_tool_call_output response_item/additional_tools response_item/configuration_update`),
  gemini: words('metadata $set $patch $rewindTo user gemini info tool_call tool_result error warning'),
  antigravity: words('USER_INPUT PLANNER_RESPONSE GENERIC SYSTEM_MESSAGE ERROR_MESSAGE CHECKPOINT'),
  hobotnica: words(`run:starting run:running run:completed run:failed run:interrupted run:cancelled run:rolled_back
    item:user_message item:assistant_message item:reasoning item:command_execution item:dynamic_tool item:file_change
    item:error item:web_search item:notification item:system_notice item:run_interrupt_request item:run_interrupt_result`),
};
// Fields every finished session has; one that no record states any more is gone.
const FIELDS = {
  claude: ['message.id', 'message.model', 'message.stop_reason', 'usage.input_tokens', 'usage.output_tokens',
    'usage.cache_read_input_tokens', 'usage.cache_creation_input_tokens'],
  codex: ['session_meta.id', 'turn_context.model', 'total_token_usage.input_tokens',
    'total_token_usage.cached_input_tokens', 'total_token_usage.output_tokens'],
  gemini: ['message.model', 'tokens.input', 'tokens.output'],
  antigravity: ['step.step_index', 'step.input_tokens', 'step.output_tokens'],
  hobotnica: ['run_attempts.nativeThreadId', 'threads.activeProviderThreadId', 'threads.lineage',
    'turnTokenUsage.inputTokens', 'turnTokenUsage.cachedInputTokens', 'turnTokenUsage.outputTokens'],
};
// Columns the adapters select. `a|b` names the two layouts of one fact.
const V2 = 'orchestration_v2_projection_';
const COLUMNS = {
  [`${V2}threads`]: words('thread_id project_id title default_provider|provider_instance_id created_at updated_at archived_at deleted_at payload_json'),
  [`${V2}runs`]: words('run_id thread_id ordinal provider provider_thread_id status requested_at completed_at payload_json'),
  [`${V2}run_attempts`]: words('thread_id run_id attempt_ordinal provider payload_json'),
  [`${V2}provider_threads`]: words('provider_thread_id thread_id provider driver status updated_at payload_json'),
  [`${V2}provider_turns`]: words('thread_id ordinal payload_json'),
  [`${V2}turn_items`]: words('thread_id run_id ordinal type status updated_at payload_json'),
  [`${V2}messages`]: words('thread_id role created_at updated_at payload_json'),
  projection_projects: words('project_id workspace_root'),
};

// ─── Shared helpers ───────────────────────────────────────

export function createDrift(provider) {
  return { provider, seen: new Set(), unknown: new Map(), missingColumns: [] };
}

// A name from a log is printed only when it can be nothing but a name.
function noteType(drift, name) {
  if (KNOWN[drift.provider].has(name)) return;
  const label = /^[\w/:.-]{1,64}$/.test(name) ? name : '(unprintable)';
  drift.unknown.set(label, (drift.unknown.get(label) || 0) + 1);
}

function noteFields(drift, scope, value) {
  for (const key of Object.keys(value || {})) drift.seen.add(`${scope}.${key}`);
}

// Share model resolution (including multi-provider clients), but calculate
// the charge separately so a regression in sessionPresentation is visible.
export function priceOf(provider, model, tokens) {
  const { rate, isDefault, isGuess } = ratesForModel(model, provider);
  if (!rate || isDefault || isGuess || tokens.availability === 'unavailable') return null;
  const longWrites = provider === 'claude' ? tokens.cacheCreate1h || 0 : 0;
  const reasoning = tokens.reasoningInOutput ? 0 : tokens.reasoningTokens || 0;
  const multiplier = provider === 'claude' && rate.match === 'haiku-5-5'
    && tokens.input + (tokens.cacheRead || 0) + (tokens.cacheCreate || 0) > 100_000 ? 5 : 1;
  return multiplier * (tokens.input * rate.input + (tokens.output + reasoning) * rate.output + (tokens.cacheRead || 0) * rate.cacheRead
    + ((tokens.cacheCreate || 0) - longWrites) * rate.cacheCreate + longWrites * 2 * rate.input) / 1e6;
}

function recentTranscripts(root, sinceMs) {
  let names;
  try { names = fs.readdirSync(root, { recursive: true }); } catch { return []; }
  return names.filter(name => name.endsWith('.jsonl')).flatMap((name) => {
    const file = path.join(root, name);
    const stat = fs.statSync(file, { throwIfNoEntry: false });
    return stat?.isFile() && stat.mtimeMs >= sinceMs ? [{ file, mtimeMs: stat.mtimeMs }] : [];
  }).sort((a, b) => b.mtimeMs - a.mtimeMs);
}

async function eachRecord(file, fold) {
  const lines = readline.createInterface({ input: fs.createReadStream(file), crlfDelay: Infinity });
  for await (const line of lines) {
    if (!line) continue;
    let record;
    try { record = JSON.parse(line); } catch { continue; }
    if (record && typeof record === 'object') fold(record);
  }
}

// ─── Claude ───────────────────────────────────────────────

export function createClaudeFold(drift, { subagent = false } = {}) {
  const messages = new Map();
  const pending = new Map();
  const totals = { input: 0, output: 0, cacheRead: 0, cacheCreate: 0 };
  const turn = { spoke: false, ended: false, failed: false };
  let cost = 0;
  let project = null;

  const addUsage = (message) => {
    const usage = message.usage;
    noteFields(drift, 'usage', usage);
    const before = messages.get(message.id) || { input: 0, output: 0, cacheRead: 0, cacheCreate: 0, cacheCreate1h: 0 };
    const now = {
      input: usage.input_tokens ?? before.input,
      output: usage.output_tokens ?? before.output,
      cacheRead: usage.cache_read_input_tokens ?? before.cacheRead,
      cacheCreate: usage.cache_creation_input_tokens ?? (usage.cache_creation
        ? (usage.cache_creation.ephemeral_5m_input_tokens ?? before.cacheCreate - before.cacheCreate1h)
          + (usage.cache_creation.ephemeral_1h_input_tokens ?? before.cacheCreate1h)
        : before.cacheCreate),
      cacheCreate1h: usage.cache_creation?.ephemeral_1h_input_tokens ?? before.cacheCreate1h,
    };
    now.model = message.model || before.model;
    messages.set(message.id, now);
    for (const field of TOKEN_FIELDS) totals[field] += now[field] - before[field];
    const [spent, already] = [priceOf('claude', now.model, now), priceOf('claude', before.model || now.model, before)];
    cost = cost === null || spent === null ? null : cost + spent - already;
  };

  return {
    add(record) {
      noteType(drift, record.subtype ? `${record.type}/${record.subtype}` : String(record.type));
      // Claude Code's own total covers everything above it, except the spend of a
      // process that died before writing one: it never lowers the running figure.
      if (record.type === 'cost-state' && Number.isFinite(record.totalCostUSD)) cost = Math.max(cost ?? 0, record.totalCostUSD);
      if (!project && typeof record.cwd === 'string' && path.isAbsolute(record.cwd)) project = record.cwd;
      const { message } = record;
      if (!message || (record.type !== 'user' && record.type !== 'assistant')) return;
      const blocks = Array.isArray(message.content) ? message.content : [];
      for (const block of blocks) noteType(drift, `block:${block?.type}`);
      const real = !record.isVirtual && !String(message.model || '').startsWith('<');
      if (record.type === 'assistant' && real) {
        noteFields(drift, 'message', message);
        if (message.usage) addUsage(message);
      }
      if (record.isSidechain && !subagent) return;
      if (record.type === 'assistant') {
        if (record.isApiErrorMessage) Object.assign(turn, { ended: true, failed: true });
        else if (real) {
          Object.assign(turn, { spoke: true, ended: ['end_turn', 'refusal', 'stop_sequence'].includes(message.stop_reason), failed: false });
          for (const block of blocks) if (block?.type === 'tool_use') pending.set(block.id, block.name);
        }
        if (turn.ended) pending.clear();
        return;
      }
      const results = blocks.filter(block => block?.type === 'tool_result');
      for (const block of results) {
        // A workflow agent answers through this call and never writes an `end_turn`.
        if (pending.get(block.tool_use_id) === 'StructuredOutput' && !block.is_error) turn.ended = true;
        pending.delete(block.tool_use_id);
      }
      if (results.length || (record.isMeta && turn.ended)) return;
      const text = typeof message.content === 'string' ? message.content : blocks.map(block => block?.text || '').join('');
      Object.assign(turn, { ended: text.startsWith('[Request interrupted by user'), failed: false });
      pending.clear();
    },
    result: () => ({ project, tokens: messages.size ? totals : null, cost: messages.size ? cost : null, ...turn }),
  };
}

function claudeIdentity(root, file) {
  const id = path.basename(file, '.jsonl');
  const [, session, rest] = file.slice(root.length + 1).match(/^[^/]+\/([^/]+)\/subagents\/(.*)$/) || [];
  if (!session) return { id, parent: null, subagent: false };
  let launcher = null;
  if (!rest.startsWith('workflows/')) {
    try { launcher = JSON.parse(fs.readFileSync(file.replace(/\.jsonl$/, '.meta.json'), 'utf8')).parentAgentId; } catch { /* no meta */ }
    if (launcher && !fs.existsSync(path.join(path.dirname(file), `agent-${launcher}.jsonl`))) launcher = null;
  }
  return { id: `subagent-${id.replace(/^agent-/, '')}`, parent: launcher || session, subagent: true };
}

async function readClaudeTruth(root, files, drift) {
  const rows = [];
  for (const { file, mtimeMs } of files) {
    if (!/^(agent-.+|[0-9a-f-]{36})\.jsonl$/.test(path.basename(file))) continue;
    const identity = claudeIdentity(root, file);
    const fold = createClaudeFold(drift, identity);
    await eachRecord(file, fold.add);
    const { spoke, ...result } = fold.result();
    if (spoke) rows.push({ ...identity, ...result, file, at: mtimeMs });
  }
  return rows;
}

// ─── Codex ────────────────────────────────────────────────

export function createCodexFold(drift) {
  const row = { parent: null, tokens: null, cost: null, ended: null, failed: false };
  let meta = null;
  let model = null;
  let thread = null;
  const billed = { input: 0, output: 0, cacheRead: 0 };
  let spent = 0;
  const counts = usage => ({
    input: Math.max(0, usage.input_tokens - (usage.cached_input_tokens || 0)),
    output: usage.output_tokens, cacheRead: usage.cached_input_tokens || 0,
    reasoningTokens: usage.reasoning_output_tokens || 0, reasoningInOutput: true,
  });
  function result() {
    // Thread records include compaction requests missing from token_count.
    // Attribute only the unpriced remainder to the final model.
    const tokens = thread || row.tokens;
    if (!tokens) return row;
    const rest = { reasoningInOutput: true };
    for (const key of Object.keys(billed)) rest[key] = tokens[key] - billed[key];
    const remainder = Object.keys(billed).some(k => rest[k] !== 0) ? priceOf('codex', model, rest) : 0;
    const cost = spent == null || remainder == null ? null : spent + remainder;
    return { ...row, tokens, cost };
  }
  return {
    add({ type, payload }) {
      const kind = payload?.type;
      noteType(drift, ['event_msg', 'response_item'].includes(type) ? `${type}/${kind}` : String(type));
      if (!payload) return;
      if (type === 'session_meta') {
        noteFields(drift, 'session_meta', payload);
        meta ??= payload;
        row.project ||= meta.cwd;
        row.parent = meta.source?.subagent?.thread_spawn?.parent_thread_id || null;
      } else if (type === 'turn_context') {
        noteFields(drift, 'turn_context', payload);
        model = payload.model || model;
        row.project ||= payload.cwd;
      } else if ((type === 'token_usage_record' || kind === 'token_usage_record') && payload.thread_token_usage) {
        const usage = payload.thread_token_usage;
        noteFields(drift, 'total_token_usage', usage);
        const total = counts(usage);
        if (payload.model) {
          const request = payload.usage ? counts(payload.usage) : { ...total };
          for (const key of Object.keys(billed)) {
            if (!payload.usage && thread) request[key] = Math.max(0, total[key] - thread[key]);
            billed[key] += request[key];
          }
          const price = priceOf('codex', payload.model, request);
          spent = spent == null || price == null ? null : spent + price;
        }
        thread = total;
      } else if (type !== 'event_msg') {
        return;
      } else if (kind === 'token_count' && payload.info?.total_token_usage) {
        const total = payload.info.total_token_usage;
        noteFields(drift, 'total_token_usage', total);
        row.tokens = counts(total);
      } else if (kind === 'task_started') {
        Object.assign(row, { ended: false, failed: false });
      } else if (['task_complete', 'turn_complete', 'turn_aborted'].includes(kind)) {
        Object.assign(row, { ended: true, failed: Boolean(payload.error) });
      }
    },
    result,
  };
}

async function readCodexTruth(files, drift) {
  const rows = [];
  for (const { file, mtimeMs } of files) {
    const fold = createCodexFold(drift);
    await eachRecord(file, fold.add);
    rows.push({ id: `codex-${path.basename(file, '.jsonl').replace('rollout-', '')}`, ...fold.result(), file, at: mtimeMs });
  }
  return rows;
}

// ─── Hobotnica and T3 Code ────────────────────────────────

const ENDED_RUNS = new Set(['completed', 'failed', 'cancelled', 'interrupted', 'rolled_back']);

function parseJson(text) {
  try { return JSON.parse(text) || {}; } catch { return {}; }
}

export function readHarnessTruth(db, sinceMs, drift) {
  // Not set up yet: no tables, so no threads.
  if (!db.prepare('SELECT 1 FROM sqlite_master LIMIT 1').get()) return { rows: [], parents: new Map() };
  const columnsOf = table => new Set(db.prepare(`PRAGMA table_info(${table})`).all().map(column => column.name));
  for (const [table, wanted] of Object.entries(COLUMNS)) {
    const actual = columnsOf(table);
    for (const column of wanted) {
      if (!column.split('|').some(name => actual.has(name))) drift.missingColumns.push(`${table}.${column}`);
    }
  }
  if (columnsOf(`${V2}threads`).has('active_provider_thread_id')) drift.seen.add('threads.activeProviderThreadId');

  const threads = new Map();
  for (const row of db.prepare(`SELECT thread_id, archived_at, deleted_at, payload_json FROM ${V2}threads`).all()) {
    const payload = parseJson(row.payload_json);
    noteFields(drift, 'threads', payload);
    const { parentThreadId = null, relationshipToParent } = payload.lineage || {};
    threads.set(row.thread_id, {
      hidden: Boolean(row.archived_at || row.deleted_at || payload.archivedAt || payload.deletedAt),
      parent: !relationshipToParent || relationshipToParent === 'subagent' ? parentThreadId : null,
      model: payload.modelSelection?.model,
    });
  }
  // The last attempt names the agent's own session id.
  const natives = new Map();
  const parents = new Map();
  const attempts = db.prepare(`SELECT thread_id, payload_json FROM ${V2}run_attempts ORDER BY rowid`).all()
    .map(row => ({ thread: row.thread_id, payload: parseJson(row.payload_json) }));
  for (const { thread, payload } of attempts) {
    noteFields(drift, 'run_attempts', payload);
    if (payload.nativeThreadId) natives.set(thread, payload.nativeThreadId);
  }
  for (const { thread, payload } of attempts) {
    const parent = natives.get(threads.get(thread)?.parent);
    if (payload.nativeThreadId && parent) parents.set(payload.nativeThreadId.toLowerCase(), parent);
  }

  const runs = new Map();
  for (const run of db.prepare(`SELECT * FROM ${V2}runs WHERE lower(provider) LIKE '%glm%' ORDER BY ordinal`).all()) runs.set(run.thread_id, run);
  const rows = [];
  const turnsOf = db.prepare(`SELECT payload_json FROM ${V2}provider_turns WHERE thread_id = ?`);
  const itemsOf = db.prepare(`SELECT type, COUNT(*) AS n FROM ${V2}turn_items WHERE thread_id = ? GROUP BY type`);
  // Hobotnica also keeps its own per-run accounts, written apart from the turns.
  const ledgerOf = columnsOf('orchestration_v2_run_ledger').has('cached_input_tokens')
    ? db.prepare('SELECT input_tokens AS i, cached_input_tokens AS c, output_tokens AS o FROM orchestration_v2_run_ledger WHERE thread_id = ? AND input_tokens IS NOT NULL')
    : null;
  for (const [thread, run] of runs) {
    const at = Date.parse(run.completed_at || run.requested_at) || 0;
    const native = natives.get(thread);
    if (at < sinceMs || !native || threads.get(thread)?.hidden !== false) continue;
    noteType(drift, `run:${run.status}`);
    for (const item of itemsOf.all(thread)) noteType(drift, `item:${item.type}`);
    const turns = turnsOf.all(thread).map(turn => parseJson(turn.payload_json).turnTokenUsage).filter(Boolean);
    for (const usage of turns) noteFields(drift, 'turnTokenUsage', usage);
    let spent = ledgerOf?.all(thread) || [];
    if (!spent.length) {
      spent = turns.filter(usage => usage.inputTokens != null)
        .map(usage => ({ i: usage.inputTokens, c: usage.cachedInputTokens || 0, o: usage.outputTokens || 0 }));
    }
    const sum = pick => spent.reduce((total, usage) => total + pick(usage), 0);
    const tokens = spent.length ? { input: sum(u => u.i - u.c), output: sum(u => u.o), cacheRead: sum(u => u.c) } : null;
    const model = parseJson(run.payload_json).modelSelection?.model || threads.get(thread).model;
    rows.push({
      id: `zai-${native}`, parent: parents.get(native.toLowerCase()) || null, tokens,
      cost: tokens && priceOf('zai', model, tokens),
      ended: ENDED_RUNS.has(run.status), failed: run.status === 'failed', at,
    });
  }
  return { rows, parents };
}

// ─── Other local stores ──────────────────────────────────

// Discover Google transcripts independently of the adapters' session lists.
// No message text, command arguments or project paths belong in the report.
function addCounts(total, input, output, read, write, reasoning) {
  total.input += Number(input) || 0;
  total.output += Number(output) || 0;
  total.cacheRead += Number(read) || 0;
  total.cacheCreate += Number(write) || 0;
  if (reasoning != null) total.reasoningTokens = (total.reasoningTokens || 0) + (Number(reasoning) || 0);
}

async function geminiMessages(file, drift) {
  function observe(msg) {
    if (!drift || !msg) return;
    noteType(drift, String(msg.type));
    if (msg.type !== 'gemini') return;
    noteFields(drift, 'message', msg);
    if (msg.tokens || msg.finishReason === 'STOP') drift.checkFields = true;
  }
  if (file.endsWith('.json')) {
    const messages = JSON.parse(fs.readFileSync(file, 'utf8')).messages || [];
    messages.forEach(observe);
    return messages;
  }
  const messages = new Map();
  await eachRecord(file, record => {
    if (drift && !record.id) {
      const kind = Object.keys(record).find(key => key.startsWith('$')) || record.type || 'metadata';
      noteType(drift, kind);
    }
    if (record.$rewindTo) {
      const ids = [...messages.keys()];
      const index = ids.indexOf(record.$rewindTo);
      if (index >= 0) for (const id of ids.slice(index)) messages.delete(id);
    }
    for (const id of record.$patch?.removeIds || []) messages.delete(id);
    if (record.$set?.messages) messages.clear();
    for (const msg of record.$set?.messages || record.messages || [record]) {
      if (!msg?.id) continue;
      observe(msg);
      messages.set(msg.id, msg.type === 'gemini' ? msg.tokens : null);
    }
  });
  return [...messages.values()].filter(Boolean).map(tokens => ({ type: 'gemini', tokens }));
}

export async function readLocalUsage(provider, file, drift = null) {
  const totals = { input: 0, output: 0, cacheRead: 0, cacheCreate: 0 };
  let usageRecords = 0;
  if (provider === 'gemini') {
    for (const { type, tokens: t } of await geminiMessages(file, drift)) {
      if (type !== 'gemini' || !t) continue;
      usageRecords++;
      const cached = t.cached ?? t.cachedContentTokenCount ?? t.cached_input_tokens ?? t.cache_read_input_tokens ?? t.cacheReadInputTokens;
      const prompt = t.promptTokenCount ?? t.input;
      const input = t.input_tokens ?? t.inputTokens ?? t.prompt_tokens ?? t.promptTokens
        ?? (prompt == null ? t.total_input_tokens : Math.max(0, prompt - (cached || 0)));
      const output = t.output ?? t.candidatesTokenCount ?? t.output_tokens ?? t.outputTokens ?? t.completion_tokens ?? t.completionTokens ?? t.total_output_tokens;
      if (input != null) drift?.seen.add('tokens.input');
      if (output != null) drift?.seen.add('tokens.output');
      addCounts(totals, input, output,
        cached, t.cache_creation_input_tokens ?? t.cacheCreationInputTokens ?? t.cache_write,
        t.thoughts ?? t.thoughtsTokenCount ?? t.reasoning_output_tokens ?? t.reasoningOutputTokens ?? t.reasoning_tokens);
    }
    return usageRecords ? totals : null;
  }
  let line = 0;
  let contextLine = 0;
  const steps = new Map();
  await eachRecord(file, row => {
    line++;
    if (provider === 'omp' && row.type === 'message' && row.message?.usage) {
      usageRecords++;
      const t = row.message.usage;
      addCounts(totals, t.input ?? t.totalInput ?? t.input_tokens, t.output ?? t.totalOutput ?? t.output_tokens,
        t.cacheRead ?? t.cache_read, t.cacheWrite ?? t.cacheCreate ?? t.cache_create, t.reasoningTokens ?? t.reasoning_tokens);
    } else if (provider === 'antigravity') {
      if (drift) noteType(drift, String(row.type));
      if (row.type !== 'PLANNER_RESPONSE') return;
      if (drift) {
        noteFields(drift, 'step', row);
        if (row.status === 'DONE' || row.input_tokens != null || row.output_tokens != null) drift.checkFields = true;
      }
      const key = Number.isInteger(row.step_index) ? row.step_index : 'line-' + line;
      steps.set(key, [row.input_tokens, row.output_tokens, row.cache_read_tokens, row.cache_creation_tokens ?? row.cache_write_tokens]);
    } else if (provider === 'kimi') {
      const t = row.type === 'usage.record' ? row.usage
        : row.message?.type === 'StatusUpdate' ? row.message.payload?.token_usage : null;
      if (!t) return;
      usageRecords++;
      addCounts(totals, t.inputOther ?? t.input_other, t.output ?? t.output_tokens,
        t.inputCacheRead ?? t.input_cache_read, t.inputCacheCreation ?? t.input_cache_creation);
    } else if (provider === 'grok') {
      const context = Number((row.params?._meta ?? row._meta)?.totalTokens);
      if (context > 0) {
        contextLine = line;
        totals.contextWindow = context;
      }
    }
  });
  for (const counts of steps.values()) {
    if (!counts.some(n => n != null && Number.isFinite(Number(n)))) continue;
    usageRecords++;
    addCounts(totals, ...counts);
  }
  // Grok exposes only context occupancy in its 400-record update tail.
  if (provider === 'grok') return contextLine && line - contextLine < 400 ? { contextWindow: totals.contextWindow } : null;
  return usageRecords ? totals : null;
}

function openCodeTruth(db, id) {
  const row = db.prepare('SELECT tokens_input, tokens_output, tokens_reasoning, tokens_cache_read, tokens_cache_write, cost, parent_id FROM session WHERE id = ?').get(id);
  if (!row) throw new Error('Missing OpenCode session');
  const tokens = { input: row.tokens_input || 0, output: row.tokens_output || 0, reasoningTokens: row.tokens_reasoning || 0,
    cacheRead: row.tokens_cache_read || 0, cacheCreate: row.tokens_cache_write || 0 };
  return { tokens, parent: row.parent_id || null, cost: row.cost == null ? null : Number(row.cost) };
}

async function deepSeekBills(file) {
  const jobs = new Map();
  await eachRecord(file, row => {
    if (!row.job_id) return;
    const job = jobs.get(row.job_id) || {};
    job.thread = row.session_id || row.thread_id || job.thread;
    if (row.event === 'started') job.started = true;
    if (row.event === 'finished') job.usage = row.usage;
    jobs.set(row.job_id, job);
  });
  const bills = new Map();
  for (const { thread, started, usage } of jobs.values()) {
    if (!started || !thread) continue;
    const bill = bills.get(thread) || { tokens: { input: 0, output: 0, cacheRead: 0, cacheCreate: 0 }, cost: null };
    if (!usage) bill.incomplete = true;
    else {
      addCounts(bill.tokens, usage.input_cache_miss_tokens, usage.output_tokens, usage.input_cache_hit_tokens, 0, usage.reasoning_tokens);
      if (usage.cost_usd != null) bill.cost = (bill.cost ?? 0) + Number(usage.cost_usd);
    }
    bills.set(thread, bill);
  }
  return bills;
}

function directories(root) {
  try {
    return fs.readdirSync(root, { withFileTypes: true }).filter(d => d.isDirectory()).map(d => path.join(root, d.name));
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
}

function discoverGoogleLogs(provider, since) {
  const home = os.homedir();
  const google = path.join(home, '.gemini');
  const logs = new Map();
  const add = (id, file, project) => {
    const stat = fs.statSync(file, { throwIfNoEntry: false });
    if (!stat?.isFile() || stat.mtimeMs < since || logs.get(id)?.mtimeMs >= stat.mtimeMs) return;
    logs.set(id, { id, file, project, mtimeMs: stat.mtimeMs });
  };
  if (provider === 'gemini') {
    for (const dir of directories(path.join(google, 'tmp'))) {
      const chats = path.join(dir, 'chats');
      if (!fs.statSync(chats, { throwIfNoEntry: false })?.isDirectory()) continue;
      const marker = path.join(dir, '.project_root');
      const stat = fs.lstatSync(marker, { throwIfNoEntry: false });
      const root = stat?.isFile() && stat.size <= 16384 ? fs.readFileSync(marker, 'utf8').trim() : '';
      for (const name of fs.readdirSync(chats)) {
        const id = /^session-(.+)\.jsonl?$/.exec(name)?.[1];
        if (id) add('gemini-' + id, path.join(chats, name), path.isAbsolute(root) ? root : null);
      }
    }
  } else {
    const { hobotnicaHomeDir } = createRequire(import.meta.url)('../../claudeville/adapters/shared.js');
    const fleet = hobotnicaHomeDir();
    const roots = ['antigravity-cli', 'antigravity', 'antigravity-ide'].map(dir => path.join(google, dir));
    for (const base of [path.join(home, '.t3', 'userdata'), path.join(fleet, 'userdata'), fleet]) {
      for (const instance of directories(path.join(base, 'providers', 'antigravity'))) {
        roots.push(path.join(instance, 'antigravity-acp'));
      }
    }
    const override = process.env.CLAUDEVILLE_ANTIGRAVITY_DIR;
    for (const root of override ? [override] : roots) {
      for (const dir of directories(path.join(root, 'brain'))) {
        const logsDir = path.join(dir, '.system_generated', 'logs');
        const file = path.join(logsDir, 'transcript.jsonl');
        add('antigravity-' + path.basename(dir).toLowerCase(),
          fs.existsSync(file) ? file : path.join(logsDir, 'transcript_full.jsonl'));
      }
    }
  }
  return [...logs.values()].sort((a, b) => b.mtimeMs - a.mtimeMs);
}

async function checkLocalAdapter(registry, adapter, since, startedAt) {
  const { provider, name } = adapter;
  const { sessionReadPaths, observeReads } = createRequire(import.meta.url)('../../claudeville/adapters/shared.js');
  const google = ['gemini', 'antigravity'].includes(provider);
  const logs = google ? discoverGoogleLogs(provider, since) : [];
  const drift = createDrift(provider);
  const windowMs = Date.now() - since;
  const poll = () => {
    const scan = observeReads(() => adapter.isAvailable() ? adapter.getActiveSessions(windowMs) : []);
    if (scan.providerError || scan.failedPaths.size) throw new Error('Local provider read failed');
    return scan.value;
  };
  let sessions = poll();
  // These adapters scan 8 MiB per poll and withhold usage until the last
  // window. Bound retries by the initial file size, even for a busy writer.
  if (['omp', 'antigravity', 'kimi'].includes(provider)) {
    const waiting = raw => !raw.tokenUsage || raw.tokenUsage.availability === 'unavailable';
    let passes = 0;
    for (const raw of sessions.slice(0, MAX_FILES).filter(waiting)) {
      const file = sessionReadPaths.get(raw)?.[0];
      const size = file && fs.statSync(file, { throwIfNoEntry: false })?.size;
      if (size >= 8 * 1024 * 1024) passes = Math.max(passes, Math.floor(size / (8 * 1024 * 1024)) + 1);
    }
    while (passes-- > 0 && sessions.some(waiting)) sessions = poll();
  }
  const rows = [];
  const village = new Map(sessions.map(raw => [raw.sessionId, registry.normalizeSession(raw, { provider })]));
  const candidates = google ? logs : sessions;
  let skipped = 0;
  let unverified = 0;
  let missingCounters = 0;
  let bills, db;
  try {
    for (const raw of candidates.slice(0, MAX_FILES)) {
      if (google) {
        const { file, id, project, mtimeMs } = raw;
        if (mtimeMs >= startedAt - MINUTE) { skipped++; continue; }
        const tokens = await readLocalUsage(provider, file, drift);
        if (fs.statSync(file, { throwIfNoEntry: false })?.mtimeMs !== mtimeMs) { skipped++; continue; }
        const session = village.get(id);
        if (!tokens) missingCounters++;
        const cost = tokens && session ? priceOf(provider, session.model, tokens) : null;
        rows.push({ id, project, tokens, cost, ended: null });
        continue;
      }
      const files = sessionReadPaths.get(raw) || [];
      const file = provider === 'grok' ? files.find(f => f.endsWith('updates.jsonl'))
        : provider === 'deepseek' ? files.find(f => path.basename(f) === 'journal.jsonl') : files[0];
      const stamp = () => {
        const stat = file && fs.statSync(file, { throwIfNoEntry: false });
        return stat?.isFile() ? stat.mtimeMs : null;
      };
      const before = stamp();
      const sharedStore = provider === 'opencode' || provider === 'deepseek';
      if (raw.lastActivity >= startedAt - MINUTE || (!sharedStore && before >= startedAt - MINUTE)) { skipped++; continue; }
      const session = village.get(raw.sessionId);
      let facts;
      if (provider === 'opencode' && before != null) {
        const { DatabaseSync } = await import('node:sqlite');
        db ??= new DatabaseSync(file, { readOnly: true });
        facts = openCodeTruth(db, raw.agentId);
      } else if (provider === 'deepseek' && before != null) {
        bills ??= await deepSeekBills(file);
        const bill = bills.get(raw.agentId);
        if (bill && !bill.incomplete) facts = bill;
      } else if (before != null && ['grok', 'kimi', 'omp'].includes(provider)) {
        const tokens = await readLocalUsage(provider, file);
        facts = { tokens, cost: !tokens || provider === 'grok' || session.tokenUsage?.availability === 'unavailable'
          ? null : priceOf(provider, session.model, tokens) };
      }
      if (before !== stamp()) { skipped++; continue; }
      // A second projection from the same adapter is not independent evidence.
      if (!facts) { unverified++; continue; }
      if (!facts.tokens) { missingCounters++; continue; }
      rows.push({ id: raw.sessionId, ended: null, ...facts });
    }
  } finally {
    db?.close();
  }
  if (!candidates.length) {
    console.log(`\n${name}: no recent local counters, nothing to compare`);
    return 0;
  }
  return report({ name, rows, skipped, unverified, missingCounters, capped: Math.max(0, candidates.length - MAX_FILES), drift, village });
}

// ─── Comparison ───────────────────────────────────────────

// Codex ids start with the time, so siblings share their first characters.
function shortId(id) {
  const [, prefix = '', rest] = id.match(/^((?:codex|subagent|zai)-)?(?:\d{4}-\d\d-\d\dT[\d-]{8}-)?(.*)$/);
  return prefix + rest.slice(0, prefix === 'codex-' ? 18 : 8);
}

export function compareSession(truth, session) {
  if (!session) return [{ field: 'session', log: 'present', village: 'absent' }];
  const differences = [];
  const check = (field, log, village, same = log === village) => {
    if (!same) differences.push({ field, log, village });
  };
  const checked = ['session'];
  if (truth.tokens) {
    checked.push('tokens');
    const usage = session.tokenUsage || {};
    const village = { ...usage, input: usage.input ?? usage.totalInput, output: usage.output ?? usage.totalOutput };
    for (const [field, value] of Object.entries(truth.tokens)) check(`tokens.${field}`, value, village[field] ?? null);
  }
  if (truth.cost != null) {
    checked.push('cost');
    const village = session.cost?.usd ?? null;
    check('cost', Number(truth.cost.toFixed(2)), village === null ? null : Number(village.toFixed(2)),
      village !== null && Math.abs(village - truth.cost) <= Math.max(0.01, truth.cost * 0.01));
  }
  const names = { awaiting_input: 'ended', working: 'open', tool_pending: 'open' };
  const turn = session.sessionEndedAt ? 'ended' : names[session.turnState] || 'unknown';
  // The process registry, the MCP journal and a subagent's launcher know of an end
  // the session's own log never states.
  const toldElsewhere = session.signalSource === 'registry' || session.subagentKind === 'mcp'
    || (truth.subagent && !truth.ended && turn === 'ended');
  if (truth.ended !== null && !toldElsewhere) {
    checked.push('turn');
    check('turn', truth.ended ? 'ended' : 'open', turn);
    check('turn.failed', truth.failed, Boolean(session.apiError));
  }
  if (truth.parent) {
    checked.push('parent');
    const village = session.parentSessionId?.toLowerCase() || '';
    check('parent', shortId(truth.parent), village ? shortId(village) : null, village.endsWith(truth.parent.toLowerCase()));
  }
  if (truth.project) {
    checked.push('project');
    check('project', 'present', session.project ? 'different' : 'absent',
      Boolean(session.project) && path.normalize(truth.project) === path.normalize(session.project));
  }
  return Object.assign(differences, { checked });
}

// ─── Report ───────────────────────────────────────────────

function report({ name, rows, skipped, unverified = 0, missingCounters = 0, capped, drift, village }) {
  const agreed = new Map();
  const differences = [];
  for (const truth of rows) {
    const found = compareSession(truth, village.get(truth.id));
    for (const field of found.checked || ['session']) {
      const tally = agreed.get(field) || { ok: 0, of: 0 };
      tally.of++;
      if (!found.some(item => item.field.split('.')[0] === field)) tally.ok++;
      agreed.set(field, tally);
    }
    differences.push(...found.map(item => ({ id: shortId(truth.id), ...item })));
  }
  const missing = [
    ...drift.missingColumns.map(column => `column ${column}`),
    ...(drift.checkFields || rows.some(row => row.ended && !row.failed) ? FIELDS[drift.provider].filter(field => !drift.seen.has(field)).map(field => `field ${field}`) : []),
  ];
  console.log(`\n${name}: ${rows.length} sessions compared, ${skipped} still being written${capped ? `, ${capped} older ones left out` : ''}`);
  if (agreed.size) console.log(`  agree    ${[...agreed].map(([field, { ok, of }]) => `${field} ${ok}/${of}`).join('  ')}`);
  if (unverified) console.log(`  unverified: ${unverified} sessions without an independent bill`);
  if (missingCounters) console.log(`  missing counters: ${missingCounters} sessions`);
  for (const { id, field, log, village: shown } of differences.slice(0, MAX_LISTED)) {
    console.log(`  DISAGREE ${id}  ${field}  log ${log}  village ${shown}`);
  }
  if (differences.length > MAX_LISTED) console.log(`  … and ${differences.length - MAX_LISTED} more`);
  if (missing.length) console.log(`  MISSING  ${missing.join(', ')}`);
  if (drift.unknown.size) {
    console.log(`  unknown record types: ${[...drift.unknown].sort((a, b) => b[1] - a[1]).map(([type, n]) => `${type} (${n})`).join(', ')}`);
  }
  return differences.length + missing.length;
}

// Large transcripts settle in the background, a few per pass.
async function settledSessions(registry, provider, windowMs) {
  const adapter = registry.adapters.find(item => item.provider === provider);
  const pending = () => adapter.getPerfStats?.()?.transcriptAggregate?.pending || 0;
  let sessions = adapter.getActiveSessions(windowMs);
  for (let pass = 0; pass < 600 && pending(); pass++) {
    await new Promise(resolve => setTimeout(resolve, 200));
    if (!pending()) sessions = adapter.getActiveSessions(windowMs);
  }
  // Codex consumes long rollouts one bounded window per poll. Wait for the
  // per-model prices before comparing, but never spin indefinitely on a writer.
  for (let pass = 0; pass < 32 && sessions.some(s =>
    s.tokenUsage?.provisional || (provider === 'codex' && s.tokenUsage?.availability === 'partial')); pass++) {
    sessions = adapter.getActiveSessions(windowMs);
  }
  return new Map(sessions.map(session => [session.sessionId, registry.normalizeSession(session, { provider })]));
}

async function main() {
  const args = process.argv.slice(2);
  if (args.includes('--help')) return console.log(HELP);
  const hours = Number(args.find(arg => arg.startsWith('--hours='))?.slice(8) ?? 24);
  if (!(hours > 0) || args.some(arg => !arg.startsWith('--hours='))) throw new Error(HELP);

  // Keep every transcript of the window in the adapters' caches at once.
  process.env.CLAUDEVILLE_CLAUDE_TRANSCRIPT_CACHE_MAX_BYTES ||= String(1024 ** 3);
  process.env.CLAUDEVILLE_DISABLE_GIT_ENRICHMENT = '1';
  const require = createRequire(import.meta.url);
  const registry = require('../../claudeville/adapters/index.js');
  const { hobotnicaHomeDir } = require('../../claudeville/adapters/shared.js');

  const startedAt = Date.now();
  const since = startedAt - hours * 60 * MINUTE;
  // A session quiet for a minute, and still unchanged at the end, holds still long enough to compare.
  const quiet = row => row.at < startedAt - MINUTE && (!row.file || fs.statSync(row.file, { throwIfNoEntry: false })?.mtimeMs === row.at);
  const none = (name, reason) => console.log(`\n${name}: ${reason}, nothing to compare`);
  let problems = 0;

  const harnesses = [];
  const parents = new Map();
  for (const [name, dir] of [['T3 Code', path.join(os.homedir(), '.t3')], ['Hobotnica', hobotnicaHomeDir()]]) {
    const file = path.join(dir, 'userdata', 'statev2.sqlite');
    if (!fs.existsSync(file)) { none(name, 'no database'); continue; }
    const drift = createDrift('hobotnica');
    const { DatabaseSync } = require('node:sqlite');
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      const truth = readHarnessTruth(db, since, drift);
      for (const [child, parent] of truth.parents) parents.set(child, parent);
      harnesses.push({ name, drift, rows: truth.rows });
    } catch (error) {
      problems++;
      console.log(`\n${name}: this parser cannot read the database (${error.code})`);
      if (drift.missingColumns.length) console.log(`  MISSING  ${drift.missingColumns.map(column => `column ${column}`).join(', ')}`);
    } finally {
      db.close();
    }
  }

  for (const [name, provider, root, read] of [
    ['Claude', 'claude', path.join(os.homedir(), '.claude', 'projects'), (files, drift, dir) => readClaudeTruth(dir, files, drift)],
    ['Codex', 'codex', path.join(os.homedir(), '.codex', 'sessions'), readCodexTruth],
  ]) {
    const all = recentTranscripts(root, since);
    const files = all.slice(0, MAX_FILES);
    if (!files.length) { none(name, `no logs in the last ${hours} h`); continue; }
    const drift = createDrift(provider);
    const rows = await read(files, drift, root);
    for (const row of rows) row.parent ||= parents.get(row.id.match(/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/)?.[0]) || null;
    const village = await settledSessions(registry, provider, Date.now() - files.at(-1).mtimeMs + MINUTE);
    const still = rows.filter(quiet);
    problems += report({ name, rows: still, skipped: rows.length - still.length, capped: all.length - files.length, drift, village });
  }

  if (harnesses.length) {
    const village = await settledSessions(registry, 'zai', Date.now() - since + MINUTE);
    for (const { name, rows, drift } of harnesses) {
      const still = rows.filter(quiet);
      problems += report({ name: `${name} (GLM)`, rows: still, skipped: rows.length - still.length, drift, village });
    }
  }

  for (const adapter of registry.adapters) {
    if (['claude', 'codex'].includes(adapter.provider)) continue;
    try {
      problems += await checkLocalAdapter(registry, adapter, since, startedAt);
    } catch (error) {
      problems++;
      console.log(`\n${adapter.name}: local check failed (${error.code || 'unreadable session'})`);
    }
  }

  console.log(problems ? `\n${problems} problems` : '\nNo disagreement');
  for (const adapter of registry.adapters) adapter.shutdown?.();
  process.exitCode = problems ? 1 : 0;
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
