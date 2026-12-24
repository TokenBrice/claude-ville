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

const HELP = `Usage: npm run truth:check -- [--hours=24]

Compares tokens, cost, final turn state and parent links of recent Claude, Codex
and Hobotnica sessions with the logs, and lists unknown record types and missing
fields or columns. Prints counts, session id prefixes and field names only.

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

const { models: MODELS } = JSON.parse(fs.readFileSync(
  new URL('../../claudeville/src/config/models.json', import.meta.url), 'utf8',
));

// US dollars at the registry's list price, null for a model it does not list.
export function priceOf(provider, model, tokens) {
  const name = String(model || '').toLowerCase().replace(/[._]/g, '-');
  const [match, rate] = MODELS.filter(row => row.provider === provider)
    .flatMap(row => row.match.map(alias => [alias, row.pricing]))
    .filter(([alias]) => name.includes(alias))
    .sort((a, b) => b[0].length - a[0].length)[0] || [];
  // A further version number means a model without a row: the village guesses its price.
  if (!rate || /^-\d{1,3}(?!\d)/.test(name.slice(name.indexOf(match) + match.length))) return null;
  const longWrites = tokens.cacheCreate1h || 0;
  return (tokens.input * rate.input + tokens.output * rate.output + (tokens.cacheRead || 0) * rate.cacheRead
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

  const addUsage = (message) => {
    const usage = message.usage;
    noteFields(drift, 'usage', usage);
    const before = messages.get(message.id) || { input: 0, output: 0, cacheRead: 0, cacheCreate: 0, cacheCreate1h: 0 };
    const now = {
      input: usage.input_tokens ?? before.input,
      output: usage.output_tokens ?? before.output,
      cacheRead: usage.cache_read_input_tokens ?? before.cacheRead,
      cacheCreate: usage.cache_creation_input_tokens ?? before.cacheCreate,
      cacheCreate1h: usage.cache_creation?.ephemeral_1h_input_tokens ?? before.cacheCreate1h,
    };
    messages.set(message.id, now);
    for (const field of TOKEN_FIELDS) totals[field] += now[field] - before[field];
    const [spent, already] = [priceOf('claude', message.model, now), priceOf('claude', message.model, before)];
    cost = cost === null || spent === null ? null : cost + spent - already;
  };

  return {
    add(record) {
      noteType(drift, record.subtype ? `${record.type}/${record.subtype}` : String(record.type));
      // Claude Code's own total covers everything above it, except the spend of a
      // process that died before writing one: it never lowers the running figure.
      if (record.type === 'cost-state' && Number.isFinite(record.totalCostUSD)) cost = Math.max(cost ?? 0, record.totalCostUSD);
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
          Object.assign(turn, { spoke: true, ended: message.stop_reason === 'end_turn', failed: false });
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
    result: () => ({ tokens: messages.size ? totals : null, cost: messages.size ? cost : null, ...turn }),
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
  return {
    add({ type, payload }) {
      const kind = payload?.type;
      noteType(drift, ['event_msg', 'response_item'].includes(type) ? `${type}/${kind}` : String(type));
      if (!payload) return;
      if (type === 'session_meta') {
        noteFields(drift, 'session_meta', payload);
        meta ??= payload;
        row.parent = meta.source?.subagent?.thread_spawn?.parent_thread_id || null;
      } else if (type === 'turn_context') {
        noteFields(drift, 'turn_context', payload);
        model = payload.model || model;
      } else if (type !== 'event_msg') {
        return;
      } else if (kind === 'token_count' && payload.info?.total_token_usage) {
        const total = payload.info.total_token_usage;
        noteFields(drift, 'total_token_usage', total);
        row.tokens = {
          input: total.input_tokens - total.cached_input_tokens, output: total.output_tokens, cacheRead: total.cached_input_tokens,
        };
      } else if (kind === 'task_started') {
        Object.assign(row, { ended: false, failed: false });
      } else if (['task_complete', 'turn_complete', 'turn_aborted'].includes(kind)) {
        Object.assign(row, { ended: true, failed: Boolean(payload.error) });
      }
    },
    result: () => ({ ...row, cost: row.tokens && priceOf('codex', model, row.tokens) }),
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
  return Object.assign(differences, { checked });
}

// ─── Report ───────────────────────────────────────────────

function report({ name, rows, skipped, capped, drift, village }) {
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
    ...(rows.some(row => row.ended && !row.failed) ? FIELDS[drift.provider].filter(field => !drift.seen.has(field)).map(field => `field ${field}`) : []),
  ];
  console.log(`\n${name}: ${rows.length} sessions compared, ${skipped} still being written${capped ? `, ${capped} older ones left out` : ''}`);
  if (agreed.size) console.log(`  agree    ${[...agreed].map(([field, { ok, of }]) => `${field} ${ok}/${of}`).join('  ')}`);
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

  console.log(problems ? `\n${problems} problems` : '\nNo disagreement');
  for (const adapter of registry.adapters) adapter.shutdown?.();
  process.exitCode = problems ? 1 : 0;
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
