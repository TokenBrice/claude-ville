/**
 * Pure turn/MCP/crew/workflow folding, subagent lineage, and tool/Git
 * evidence helpers for the Claude Code adapter.
 */
const path = require('path');
const {
  dedupeGitEvents,
  extractCommand,
  extractGitEventsFromCommandSource,
  frozenGitEventFields,
  stableHash,
} = require('../gitEvents');
const { trimCache } = require('../shared');
const { classifyPendingTool, selectPendingTool, deriveTurnState, toEpochMs } = require('../turnState');
const { toolResultLocation } = require('../toolResults');
const { boundFinalText, finalMessage, sanitizeDialogueText } = require('../dialogue');
const {
  TRANSCRIPT_PROJECTION_FIELD_BYTES,
  isClaudeConversationRecord,
  isClaudeModelStub,
  isClaudeWrapper,
  isToolResultOnly,
  readSendMessageRecipient,
  summarizeToolInput,
  toolResultMetadata,
} = require('./claudeProjection');
const { keepsThreadOpen } = require('./claudeRegistry');

const SEND_MESSAGE_MAX_EDGES = 10;
const TRANSCRIPT_MAX_AGENT_LAUNCHES = 2048;

// PV-2 — background work a session started and has not heard back from:
// async `Agent` launches (and `SendMessage` resumes), `Workflow` runs,
// teammates, `run_in_background` Bash and Monitor watches. Each start carries ids the
// harness later quotes in a `<task-notification>` (`<task-id>`,
// `<tool-use-id>`); a notification with a status, or a `TaskStop`, ends it.
// Folded over the whole transcript with the aggregate, so a launch far
// behind the tail window still counts. An ended agent or workflow keeps its
// item with `endedAt`, the proof that releases a helper stopped mid-call. The
// list is replaced, never mutated, so clones and provisional folds share it
// safely.
const BACKGROUND_ITEM_LIMIT = 64;
// A background shell with no notification counts at most this long, and so
// does a crew member silent inside one tool call.
const BACKGROUND_SHELL_MAX_MS = 30 * 60 * 1000;
// A crew member silent between calls may be in a long think.
const CREW_THINK_MAX_MS = 5 * 60 * 1000;
// A `TaskStop` is logged just before the agent it stops writes its last row.
const CREW_STOP_GRACE_MS = 5000;
const TASK_NOTIFICATION_PATTERN = /<task-notification>([\s\S]*?)(?:<\/task-notification>|$)/g;
const TASK_STOP_TOOLS = new Set(['TaskStop', 'KillShell', 'KillBash']);

// Fold the same bounded state for the full transcript and for the provisional
// tail shown while a large transcript's first asynchronous scan is running.
const PENDING_CALL_LIMIT = 64;
// Keep only ids returned by fleet launch calls. Ordinary conversation and
// command output can mention the same id without establishing parentage.
const FLEET_LAUNCH = /^mcp__(codex|glm|deepseek)(?:-cc-mcp)?__(?:start|ask|continue|batch|review)(?:_|$)/i;
// Claude reports a Bash failure as `is_error` with `Exit code N` leading the
// result text; a successful result carries stdout/stderr in toolUseResult.
const CLAUDE_EXIT_CODE_PATTERN = /^(?:Error: )?Exit code (\d+)/m;
// The user declining or interrupting a call is not an outcome of the call.
const CLAUDE_REJECTED_RESULT_PATTERN = /^\s*(?:The user doesn't want to proceed with this tool use|\[Request interrupted by user)/;
// Output lines the git parser (lib/gitShellParser.js) reads as evidence:
// commit and push result lines, their failures, bare or logged shas, forge
// URLs, merge confirmations and check failures. Deliberately a superset.
const GIT_EVIDENCE_LINE = /^[\s+*=!-]*(?:\[|[0-9a-f]{4,40}\.\.)|^[ +*=!-]\t|^\s*!|^To \S|^(?:error|fatal|hint|remote):|nothing to commit|no changes added to commit|nothing added to commit|up-to-date|updates were rejected|^branch '.*' set up|permission denied|could not read from remote repository|authentication failed|^\s*(?:commit )?[0-9a-f]{7,40}(?:\s|$)|pull request|(?:^|\s)fail(?:\s|$)|[1-9]\d* failing|https?:\/\/(?:www\.)?github\.com\//i;
// The parser quotes at most the last 2,048 characters of an output.
const GIT_OUTPUT_TAIL_CHARS = 2048;

// ─── Background Work & Launch Folding ──────────────────────

function backgroundId(value) {
  return typeof value === 'string' && value.trim() ? value.trim().slice(0, 256) : null;
}

function boundedMetaText(value, maxLength) {
  return typeof value === 'string' && value.trim() ? value.trim().slice(0, maxLength) : null;
}

// Harness notices only: a queued notification, its mid-turn delivery, or a
// user record's own text. Never an assistant quoting one or a tool result
// that read a file holding one.
function harnessNoticeText(entry) {
  if (entry.type === 'queue-operation') {
    return entry.operation === 'enqueue' && typeof entry.content === 'string' ? entry.content : '';
  }
  if (entry.type === 'attachment') {
    const attachment = entry.attachment;
    return attachment?.type === 'queued_command' && typeof attachment.prompt === 'string' ? attachment.prompt : '';
  }
  if (entry.type !== 'user') return '';
  const content = entry.message?.content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.filter(block => block?.type === 'text' && typeof block.text === 'string').map(block => block.text).join('\n');
}

// The ids every finished task in `text` names. A Monitor `<event>` without
// a status is news from a watch that still runs, not its end.
function finishedTaskIds(text) {
  if (!text || !text.includes('<task-notification>')) return [];
  const ids = [];
  for (const [, body] of text.matchAll(TASK_NOTIFICATION_PATTERN)) {
    if (body.includes('<event>') && !body.includes('<status>')) continue;
    for (const tag of ['task-id', 'tool-use-id']) {
      const id = backgroundId(body.match(new RegExp(`<${tag}>([^<]{1,256})</${tag}>`))?.[1]);
      if (id) ids.push(id);
    }
  }
  return ids;
}

function foldBackgroundWork(items, entry, stops) {
  if (!entry || typeof entry !== 'object') return items;
  let next = items;
  const at = toEpochMs(entry.timestamp ?? entry.created_at);
  const end = (ids) => {
    const named = item => item.endedAt == null && item.ids.some(id => ids.includes(id));
    if (!next.some(named)) return;
    next = next.flatMap((item) => {
      if (!named(item)) return [item];
      return item.agentId || item.runId ? [{ ...item, endedAt: at ?? 0 }] : [];
    });
  };
  const start = (item) => {
    const others = next.filter(other => !other.ids.some(id => item.ids.includes(id)));
    next = [
      ...others.filter(other => other.endedAt != null).slice(-BACKGROUND_ITEM_LIMIT),
      ...[...others.filter(other => other.endedAt == null), item].slice(-BACKGROUND_ITEM_LIMIT),
    ];
  };

  if (entry.type === 'assistant' && Array.isArray(entry.message?.content)) {
    for (const block of entry.message.content) {
      if (block?.type !== 'tool_use') continue;
      if (TASK_STOP_TOOLS.has(block.name)) {
        const id = backgroundId(block.input?.task_id) || backgroundId(block.input?.shell_id) || backgroundId(block.input?.bash_id);
        const callId = backgroundId(block.id);
        if (id && callId) {
          stops.set(callId, id);
          trimCache(stops, BACKGROUND_ITEM_LIMIT);
        }
      } else if (block.name === 'Monitor' && backgroundId(block.id)) {
        start({ kind: 'monitor', ids: [backgroundId(block.id)], agentId: null, at });
      }
    }
    return next;
  }

  if (entry.type === 'user' && Array.isArray(entry.message?.content)) {
    const blocks = entry.message.content.filter(item => item?.type === 'tool_result');
    for (const [index, block] of blocks.entries()) {
      const toolUseId = backgroundId(block.tool_use_id);
      const result = toolResultMetadata(entry, blocks, index);
      const target = stops.get(toolUseId);
      stops.delete(toolUseId);
      if (block.is_error === true || result?.success === false || result?.status === 'failed' || result?.interrupted) {
        if (toolUseId) end([toolUseId]);
        continue;
      }
      if (target) {
        end([target]);
        continue;
      }
      const bashId = backgroundId(result?.backgroundTaskId);
      const teammate = result?.status === 'teammate_spawned';
      const agentId = backgroundId(result?.isAsync === true || teammate ? result.agentId : null)
        || backgroundId(result?.resumedAgentId);
      const runId = result?.status === 'async_launched' && backgroundId(result.taskId) ? backgroundId(result.runId) : null;
      if (runId) {
        start({ kind: 'workflow', ids: [backgroundId(result.taskId), toolUseId].filter(Boolean), agentId: null, runId, at });
      } else if (bashId) {
        start({ kind: 'bash', ids: [bashId, toolUseId].filter(Boolean), agentId: null, at });
      } else if (agentId) {
        start({ kind: teammate ? 'teammate' : 'agent', ids: [agentId, toolUseId].filter(Boolean), agentId, at });
      } else if (toolUseId && backgroundId(result?.taskId)
        && next.some(item => item.kind === 'monitor' && item.ids.includes(toolUseId))) {
        // A Monitor's result names the task id its notifications quote.
        next = next.map(item => (item.kind === 'monitor' && item.ids.includes(toolUseId)
          ? { ...item, ids: [...item.ids, backgroundId(result.taskId)] }
          : item));
      }
    }
  }
  end(finishedTaskIds(harnessNoticeText(entry)));
  return next;
}

function foldAgentLaunches(aggregate, msg) {
  if (msg.role !== 'assistant' || !Array.isArray(msg.content)) return;
  for (const block of msg.content) {
    if (block?.type !== 'tool_use' || block.name !== 'Agent' || !block.input) continue;
    const prompt = typeof block.input.prompt === 'string' ? block.input.prompt : '';
    aggregate.launches.push({
      name: typeof block.input.description === 'string' ? block.input.description.substring(0, 256) : null,
      agentType: 'sub-agent',
      subagentKind: typeof block.input.subagent_type === 'string'
        ? block.input.subagent_type.substring(0, 128)
        : null,
      promptHash: prompt ? stableHash(prompt) : null,
      // PV-15 — the id a child's meta file names (`toolUseId`).
      toolUseId: typeof block.id === 'string' && block.id ? block.id.substring(0, 256) : null,
    });
    if (aggregate.launches.length > TRANSCRIPT_MAX_AGENT_LAUNCHES) {
      aggregate.launches.splice(0, aggregate.launches.length - TRANSCRIPT_MAX_AGENT_LAUNCHES);
    }
  }
}

// ─── Turn & MCP Launch Folding ─────────────────────────────

function cloneClaudeActivity(activity) {
  const clone = { ...activity };
  for (const key of ['main', 'whole']) {
    const turn = activity[key];
    if (turn) clone[key] = { ...turn, pending: turn.pending.slice(), recentResults: turn.recentResults.slice() };
  }
  return clone;
}

function foldClaudeActivity(activity, entry, msg, projection) {
  // A custom slash command may start a real model turn. Only its local
  // output proves otherwise, sometimes on a later transcript append.
  const text = msg.role === 'user' && (Array.isArray(msg.content)
    ? msg.content.find(block => block?.type === 'text')?.text : msg.content);
  if (typeof text === 'string' && /^\s*<local-command-(?:stdout|stderr)>/i.test(text)) {
    const saved = activity.beforeCommand;
    if (saved && !entry.isSidechain) {
      const previous = cloneClaudeActivity(saved.activity);
      activity.main = previous.main;
      activity.whole = previous.whole;
      if (projection) projection.lastTurnDurationMs = saved.duration;
      delete activity.beforeCommand;
    }
    return false;
  }
  if (typeof text === 'string' && /^\s*<local-command-caveat>/i.test(text)) return false;
  if (!entry.isSidechain) delete activity.beforeCommand;
  if (typeof text === 'string') {
    if (/^\s*(?:<command-name>\s*)?\/(?:effort|model|compact)(?:\s|<\/command-name>|$)/i.test(text)) return false;
    if (!entry.isSidechain && /^\s*<command-name>/i.test(text)) {
      activity.beforeCommand = { activity: cloneClaudeActivity(activity), duration: projection?.lastTurnDurationMs };
    }
  }

  // Until a main-thread assistant appears, a subagent may still be the only
  // speaker. Its unmarked prompts and results belong to the whole-file turn.
  let prompt = false;
  if (!entry.isSidechain) {
    activity.main ??= { pending: [], recentResults: [] };
    prompt = foldClaudeTurn(activity.main, entry, msg);
  }
  if (!activity.main?.hasAssistant) {
    activity.whole ??= { pending: [], recentResults: [] };
    foldClaudeTurn(activity.whole, entry, msg);
  } else if (activity.whole) {
    delete activity.whole;
  }
  return prompt;
}

function resultJobIds(block, result) {
  const ids = new Set();
  const parts = Array.isArray(block.content) ? block.content.slice(0, 32) : [block.content];
  if (Array.isArray(result)) parts.push(...result.slice(0, 32));
  else parts.push(result?.structuredContent || result);
  for (const part of parts) {
    if (typeof part?.job_id === 'string' && /^[a-z0-9][a-z0-9_-]{0,127}$/i.test(part.job_id)) ids.add(part.job_id);
    const text = typeof part === 'string' ? part : part?.text;
    if (typeof text !== 'string') continue;
    // Some start tools return a labelled field, others print the minted id in a sentence.
    const jobId = /\bjob[_ -]?id["']?\s*[:=]\s*["']?([a-z0-9][a-z0-9_-]{0,127})(?![a-z0-9_/-])|\b[a-z]{1,12}_[a-z0-9]{1,24}_[a-f0-9]{8}\b/gi;
    for (const match of text.slice(0, 32 * 1024).matchAll(jobId)) {
      ids.add(match[1] || match[0]);
      if (ids.size >= 32) return [...ids];
    }
  }
  return [...ids];
}

function recordMcpLaunch(turn, fleet, ids) {
  for (const id of ids) {
    const key = `${fleet}:${id}`;
    if (!turn.mcpJobs?.includes(key)) turn.mcpJobs = [...(turn.mcpJobs || []).slice(-255), key];
  }
}

function turnClosed(turn) {
  return ['end_turn', 'refusal', 'stop_sequence'].includes(turn?.stopReason) || Boolean(turn?.apiError) || turn?.closedAt != null;
}

// Two turns end without an `end_turn` message: an agent that answers through a
// `StructuredOutput` call, and one the user (or a stopped run) cut short.
function closeTurn(turn, at) {
  turn.closedAt = at ?? turn.lastMessageAt ?? 0;
  turn.pending = [];
  turn.recentResults = [];
  turn.replDescription = null;
}

function isInterruption(content) {
  const text = typeof content === 'string' ? content
    : (Array.isArray(content) ? content : []).flatMap(block => (block?.type === 'text' && block.text) || []).join('\n');
  return /^\[Request interrupted by user[^\]]*\]$/.test(text.trim());
}

function noteCalledTool(turn, name, input, project) {
  if (name === 'REPL') {
    const raw = input?.description;
    turn.replDescription = typeof raw === 'string'
      ? sanitizeDialogueText(raw, { project }).text.slice(0, 120) || null : null;
  } else if (name && name !== 'Poll') {
    turn.lastTool = name;
    turn.lastToolInput = summarizeToolInput(input);
  }
}

function pushPendingCall(turn, call) {
  turn.pending.push({ ...call, description: isClaudeWrapper(call.name) ? turn.replDescription : null });
  if (turn.pending.length > PENDING_CALL_LIMIT) {
    const running = turn.pending.findIndex(item => !classifyPendingTool({ tool: item.name }).blocked);
    turn.pending.splice(Math.max(0, running), 1);
  }
}

// Interactive sessions can log a `call-started` row when a call begins and its
// tool row only when it ends. The started call is pending until then.
function foldStartedCall(activity, entry) {
  const turn = activity.main;
  if (!turn || entry.isSidechain || turnClosed(turn) || typeof entry.toolUseId !== 'string' || !entry.toolUseId) return;
  const id = entry.toolUseId.slice(0, TRANSCRIPT_PROJECTION_FIELD_BYTES);
  if (turn.pending.some(call => call.id === id) || turn.recentResults.some(result => result.id === id)) return;
  const name = typeof entry.name === 'string' ? entry.name.slice(0, TRANSCRIPT_PROJECTION_FIELD_BYTES) : null;
  const at = toEpochMs(entry.timestamp);
  if (at != null) turn.lastMessageAt = Math.max(turn.lastMessageAt || 0, at);
  turn.hasAssistant = true;
  delete activity.whole;
  delete activity.beforeCommand;
  noteCalledTool(turn, name, entry.input, entry.cwd);
  pushPendingCall(turn, { id, name, at, started: true, input: summarizeToolInput(entry.input) });
}

function foldClaudeTurn(turn, entry, msg) {
  // The newest process decides: a `claude -p` run someone reopened is theirs.
  if (entry.entrypoint) turn.headless = entry.entrypoint === 'sdk-cli';
  const at = toEpochMs(entry.timestamp ?? entry.created_at);
  if (at != null) turn.lastMessageAt = Math.max(turn.lastMessageAt || 0, at);
  if (msg.role === 'user') {
    if (isInterruption(msg.content)) {
      if (turnClosed(turn)) return false;
      closeTurn(turn, at);
      turn.interrupted = true;
      // Text cut short is not a closing message.
      turn.text = turn.finalText ?? null;
      return false;
    }
    if (!isToolResultOnly(msg.content)) {
      if (entry.isMeta && at !== null && turn.assistantAt != null && at < turn.assistantAt) return false;
      if (turnClosed(turn)) turn.finalText = turn.text;
      turn.text = null;
      turn.startedAt = at;
      turn.messageId = null;
      turn.stopReason = null;
      turn.apiError = null;
      turn.closedAt = null;
      turn.interrupted = false;
      turn.replDescription = null;
      turn.pending = [];
      turn.recentResults = [];
      return true;
    }
    for (const block of msg.content) {
      if (typeof block.tool_use_id !== 'string') continue;
      const id = block.tool_use_id.slice(0, TRANSCRIPT_PROJECTION_FIELD_BYTES);
      const index = turn.pending.findIndex(call => call.id === id);
      const [call] = index >= 0 ? turn.pending.splice(index, 1) : [];
      const answered = block.is_error !== true;
      if (call) {
        const fleet = !entry.isSidechain && FLEET_LAUNCH.exec(call.name)?.[1];
        if (fleet) recordMcpLaunch(turn, fleet, resultJobIds(block, entry.toolUseResult));
        if (call.name === 'StructuredOutput' && answered) closeTurn(turn, at);
      }
      // Remember completed ids too: a delayed copy of an already paired
      // call is no more a new response than a result-before-use pair.
      turn.recentResults.push(!call || call.started
        ? { id, answered, at, jobIds: entry.isSidechain ? [] : resultJobIds(block, entry.toolUseResult) }
        : { id });
      if (turn.recentResults.length > PENDING_CALL_LIMIT) turn.recentResults.shift();
    }
    return false;
  }
  if (msg.role !== 'assistant') return false;
  turn.hasAssistant = true;
  // Resolve buffered calls before treating a message id as a new response.
  // An older row can arrive after a question that still needs an answer.
  const fresh = [];
  let delayed = false;
  for (const block of Array.isArray(msg.content) ? msg.content : []) {
    if (block?.type !== 'tool_use') continue;
    const id = typeof block.id === 'string' && block.id.slice(0, TRANSCRIPT_PROJECTION_FIELD_BYTES);
    const result = id && turn.recentResults.find(item => item.id === id);
    if (!result) {
      fresh.push(block);
      continue;
    }
    delayed = true;
    const fleet = !entry.isSidechain && FLEET_LAUNCH.exec(block.name)?.[1];
    if (fleet && result.jobIds) recordMcpLaunch(turn, fleet, result.jobIds);
    if (block.name === 'StructuredOutput' && result.answered) closeTurn(turn, result.at);
  }
  if (delayed && !fresh.length) return false;
  turn.assistantAt = at;
  turn.closedAt = null;
  turn.interrupted = false;
  // Claude emits sibling blocks under one message id. A subsequent model
  // response proves the earlier calls returned, even if a result was too
  // large to retain. Virtual REPL events are not a new model response.
  if (!entry.isVirtual && typeof msg.id === 'string' && msg.id) {
    if (turn.messageId && turn.messageId !== msg.id) {
      turn.pending = turn.pending.filter(call => call.started);
    }
    turn.messageId = msg.id;
  }
  turn.stopReason = !entry.isVirtual && ['end_turn', 'rate_limited', 'refusal', 'stop_sequence'].includes(msg.stop_reason)
    ? msg.stop_reason : null;
  turn.apiError = entry.isApiErrorMessage ? {
    kind: typeof entry.error === 'string' && entry.error ? entry.error.slice(0, 64) : 'api_error',
    status: Number.isFinite(entry.apiErrorStatus) ? entry.apiErrorStatus : null,
    at,
  } : null;
  if (!entry.isVirtual && !entry.isApiErrorMessage && !isClaudeModelStub(msg.model)) {
    const text = typeof msg.content === 'string' ? msg.content
      : (Array.isArray(msg.content) ? msg.content : []).flatMap(block => (block?.type === 'text' && block.text) || []).join('\n\n');
    if (text.trim()) turn.text = boundFinalText(text);
  }
  if (turnClosed(turn)) {
    turn.pending.length = 0;
    turn.replDescription = null;
  }
  for (const block of fresh) {
    const name = typeof block.name === 'string' ? block.name.slice(0, TRANSCRIPT_PROJECTION_FIELD_BYTES) : null;
    noteCalledTool(turn, name, block.input, entry.cwd);
    if (typeof block.id !== 'string' || !block.id) continue;
    const id = block.id.slice(0, TRANSCRIPT_PROJECTION_FIELD_BYTES);
    const known = turn.pending.findIndex(call => call.id === id);
    if (known < 0) pushPendingCall(turn, { id, name, at });
    // The tool row takes over from its `call-started` row.
    else if (turn.pending[known].started) turn.pending[known] = { ...turn.pending[known], started: false };
  }
  return false;
}

function deriveClaudeTurnState(turn) {
  const pending = selectPendingTool(turn?.pending, 'claude');
  const apiError = pending ? null : turn?.apiError ?? null;
  return {
    ...deriveTurnState({
      known: turn?.hasAssistant === true || turn?.closedAt != null,
      pendingTool: pending ? pending.name || 'unknown' : null,
      pendingSince: pending?.at,
      turnEnded: turnClosed(turn),
      turnEndedAt: turn?.closedAt ?? turn?.assistantAt,
      provider: 'claude',
    }),
    rateLimit: { enforced: turn?.stopReason === 'rate_limited' },
    apiError,
    signalSource: 'transcript',
    turnStartedAt: turn?.startedAt ?? null,
    script: isClaudeWrapper(pending?.name) && pending.at != null
      ? { tool: pending.name, description: pending.description, since: pending.at } : null,
  };
}

function applyRegistryToTurnState(turn, state, record) {
  if (!record) return state;
  const observed = { signalSource: 'registry', signalCertainty: 'observed', signalObservedAt: record.at };
  if (record.endedAt && record.endEvidenceAt >= (turn?.startedAt || 0)) {
    if (keepsThreadOpen(record, state)) return state;
    return {
      ...state, ...deriveTurnState({ known: false }), ...observed,
      script: null, sessionEndedAt: record.endedAt, signalObservedAt: record.endedAt,
    };
  }
  if (!record.status || record.at < (turn?.startedAt || 0)) return state;
  if (record.status === 'busy') {
    if (state.turnState === 'awaiting_input' && record.at <= state.awaitingSince) return state;
    return { ...state, ...(state.pendingTool ? {} : deriveTurnState()), ...observed };
  }
  if (record.at < (turn?.lastMessageAt || 0)) return state;
  if (record.status === 'waiting') {
    return {
      ...state, ...observed, turnState: 'tool_pending', waitReason: state.waitReason || record.waitReason,
      awaitingSince: record.at,
    };
  }
  // An idle process is in no call that only logged its start, nor in one older
  // than itself: whoever made those calls died in them.
  const inCall = turn?.pending.some(call => !call.started && !(call.at < record.startedAt));
  if (inCall || state.turnState === 'awaiting_input') return state;
  return { ...state, ...deriveTurnState({ turnEnded: true, turnEndedAt: record.at }), ...observed, script: null };
}

// The last closed turn's own closing message; a running turn keeps the previous one.
function formatFinalMessage(turn, project = null) {
  return finalMessage(turnClosed(turn) ? turn.text : turn?.finalText, { project });
}

// ─── Tool Completion, List Folding & Git Evidence ──────────

function claudeToolCompletion(entry, block) {
  const tur = block.toolUseResult;
  const parts = [];
  if (tur && typeof tur === 'object') {
    if (typeof tur.stdout === 'string') parts.push(tur.stdout);
    if (typeof tur.stderr === 'string') parts.push(tur.stderr);
  }
  if (typeof block.content === 'string') {
    parts.push(block.content);
  } else if (Array.isArray(block.content)) {
    for (const item of block.content) {
      if (item?.type === 'text' && typeof item.text === 'string') parts.push(item.text);
    }
  }
  const output = parts.join('\n');
  const isError = block.is_error === true;
  const interrupted = tur && typeof tur === 'object' && tur.interrupted === true;
  const exitMatch = CLAUDE_EXIT_CODE_PATTERN.exec(output);
  const completion = {
    output: output.length > 64 * 1024 ? output.slice(-64 * 1024) : output,
    completedAt: entry.timestamp ?? entry.created_at ?? null,
  };
  if (interrupted) {
    completion.status = 'cancelled';
    completion.interrupted = true;
  } else {
    completion.success = !isError;
    if (CLAUDE_REJECTED_RESULT_PATTERN.test(output)) completion.rejected = true;
    if (exitMatch) {
      completion.exitCode = Number(exitMatch[1]);
      completion.exitCodeSource = 'exit';
    } else if (!isError) {
      completion.exitCode = 0;
      completion.exitCodeSource = 'flag';
    } else {
      completion.exitCodeSource = 'flag';
    }
  }
  return completion;
}

/**
 * Provider-reported outcomes of finished Claude tool calls, paired by
 * `tool_use_id` inside the cached transcript tail (see adapters/README.md,
 * "Command results"):
 *
 * - `is_error: true` with `Exit code N` -> N (`exitCodeSource: 'exit'`);
 *   `is_error: true` without a code -> 1 (`'flag'`); `is_error: false` -> 0
 *   (`'flag'`). No `is_error` at all is no claim, and produces no record.
 * - Background commands (`run_in_background`, `backgroundTaskId`) and async
 *   agent launches (`isAsync`) only report that something started; interrupted
 *   or user-rejected calls never ran to an end. None of them is published.
 */
function foldToolResult(list, use, { id, isError, virtual, background, completion }) {
  if (use.background || background || typeof isError !== 'boolean') return;
  if ((virtual || use.virtual) && !isError && !['Bash', 'PowerShell'].includes(use.name)) return;
  const completedAt = toEpochMs(completion.completedAt);
  if (!completedAt || completion.status === 'cancelled' || completion.rejected) return;
  const reportedExit = isError && completion.exitCodeSource === 'exit';
  const result = {
    line: use.line,
    callId: id,
    tool: use.name || 'unknown',
    detail: use.detail,
    exitCode: reportedExit ? completion.exitCode : (isError ? 1 : 0),
    exitCodeSource: reportedExit ? 'exit' : 'flag',
    durationMs: use.at ? Math.max(0, completedAt - use.at) : null,
    completedAt,
    source: 'transcript',
    location: use.location,
    noOutput: !completion.output.replace(CLAUDE_EXIT_CODE_PATTERN, '').trim(),
  };
  // Detail history is chronological and longer than either result bucket.
  list.outcomes.set(result.callId, {
    ...(!isError || reportedExit ? { toolExitCode: result.exitCode } : {}),
    exitCodeSource: result.exitCodeSource,
    ...(result.durationMs != null ? { durationMs: result.durationMs } : {}),
  });
  trimCache(list.outcomes, 100);
  const bucket = result.exitCode ? list.failures : list.successes;
  // Newest first, with the later record first on equal timestamps.
  const index = bucket.findIndex(item => item.completedAt <= completedAt);
  bucket.splice(index < 0 ? bucket.length : index, 0, result);
  if (bucket.length > 10) bucket.pop();
  list.uses.delete(id);
}

function createTranscriptList() {
  return {
    line: 0, summaryTail: [], modelInTail: null, permissionMode: null, cwds: [],
    edges: [], uses: new Map(), outcomes: new Map(), failures: [], successes: [], gitCalls: [], early: new Map(),
  };
}

function cloneTranscriptList(list) {
  return {
    ...list, summaryTail: list.summaryTail.slice(), edges: list.edges.slice(), cwds: list.cwds.slice(),
    uses: new Map(list.uses), outcomes: new Map(list.outcomes), failures: list.failures.slice(), successes: list.successes.slice(),
    gitCalls: list.gitCalls.slice(), early: new Map(list.early),
  };
}

// Retain presentation inputs only. In particular, tool output and command
// bodies never enter the summary or pending-call windows. Git commands need
// their original evidence for later repository resolution and frozen refs.
function mayHaveGitEvent(command) {
  const possible = text => /\bgh\b/.test(text) || (/\bgit\b/.test(text) && /\b(?:commit|push|pull|fetch)\b/.test(text));
  return possible(command) || (/["'\\]/.test(command) && possible(command.replace(/["'\\]/g, '')));
}

function compactGitOutput(output) {
  if (output.length <= GIT_OUTPUT_TAIL_CHARS * 2) return output;
  // The parser reads a JSON document's strings, not its lines.
  if (/^\s*[[{"]/.test(output)) {
    try { JSON.parse(output); return output; } catch { /* plain text */ }
  }
  const tailStart = output.lastIndexOf('\n', output.length - GIT_OUTPUT_TAIL_CHARS) + 1;
  if (!tailStart) return output;
  const lines = output.slice(0, tailStart - 1).split('\n');
  const first = lines.findIndex(line => line.trim());
  const kept = lines.filter((line, index) => index === first || GIT_EVIDENCE_LINE.test(line));
  kept.push(output.slice(tailStart));
  // The round trip copies the text: a lone slice would retain all of `output`.
  return JSON.parse(JSON.stringify(kept.join('\n')));
}

function compactGitCompletion(completion) {
  return completion && { ...completion, output: compactGitOutput(completion.output) };
}

function createTranscriptListFolder({ boundString, projectEntry, scanLines = 5000 }) {
  return function foldTranscriptList(list, raw) {
    const line = ++list.line;
    const cutoff = line - scanLines;
    if (cutoff > 0) {
      for (const items of [list.edges, list.cwds, list.gitCalls]) {
        while (items[0]?.line <= cutoff) items.shift();
      }
      for (const calls of [list.uses, list.early]) {
        for (const [id, call] of calls) {
          if (call.line > cutoff) break;
          calls.delete(id);
        }
      }
      for (const bucket of [list.failures, list.successes]) {
        for (let i = bucket.length - 1; i >= 0; i--) if (bucket[i].line <= cutoff) bucket.splice(i, 1);
      }
      if (list.permissionLine <= cutoff) list.permissionMode = null;
      if (list.modelLine <= cutoff) list.modelInTail = null;
    }
    if (typeof raw?.permissionMode === 'string' && raw.permissionMode) {
      list.permissionMode = boundString(raw.permissionMode, TRANSCRIPT_PROJECTION_FIELD_BYTES);
      list.permissionLine = line;
    }
    if (typeof raw?.cwd === 'string' && path.isAbsolute(raw.cwd)) {
      const cwd = boundString(raw.cwd, TRANSCRIPT_PROJECTION_FIELD_BYTES);
      if (list.cwds.at(-1)?.cwd === cwd) list.cwds.pop();
      list.cwds.push({ line, cwd });
    }
    if (!isClaudeConversationRecord(raw) || !raw.message) return;
    const entry = projectEntry(raw);
    const msg = entry.message;
    if (msg?.role === 'assistant') {
      const { timestamp, isVirtual, isApiErrorMessage } = entry;
      if (msg.model && !isVirtual && !isApiErrorMessage && !isClaudeModelStub(msg.model)) {
        list.modelInTail = msg.model;
        list.modelLine = line;
      }
      const content = [];
      if (list.summaryTail.length === 30) list.summaryTail.shift();
      list.summaryTail.push({
        timestamp, isVirtual, isApiErrorMessage, message: { model: msg.model, role: 'assistant', content },
      });
      if (!Array.isArray(msg.content)) return;
      for (const [index, block] of msg.content.entries()) {
        if (block.type === 'text' || block.type === 'thinking') content.push(block);
        if (block.type !== 'tool_use') continue;
        const { id, name, input } = block;
        content.push({
          type: 'tool_use', id, name, summary: summarizeToolInput(input),
          input: input?.description || input?.activeForm || input?.subject
            ? { description: input.description, activeForm: input.activeForm, subject: input.subject } : null,
        });
        if (name === 'SendMessage') {
          const recipient = readSendMessageRecipient(input);
          if (recipient) {
            const summary = typeof input.summary === 'string' ? input.summary.trim() : '';
            list.edges.push({ line, edge: {
              recipient, messageType: typeof input.type === 'string' && input.type ? input.type : 'message',
              summary: summary ? summary.substring(0, 80) : null, ts: timestamp || 0,
            } });
            if (list.edges.length > SEND_MESSAGE_MAX_EDGES) list.edges.shift();
          }
        }
        // A repeated tool row must not erase its already paired completion.
        if (id && list.outcomes.has(id)) continue;
        if (id && !isClaudeWrapper(name)) {
          list.uses.delete(id);
          list.uses.set(id, {
            line, name, at: toEpochMs(timestamp ?? entry.created_at), virtual: isVirtual, background: input?.run_in_background === true,
            detail: summarizeToolInput(input, { maxLength: 80, basenameFile: false }) || '',
            location: toolResultLocation({ cwd: entry.cwd, command: input?.command }),
          });
          trimCache(list.uses, PENDING_CALL_LIMIT);
        }
        const command = extractCommand(input);
        if (command && mayHaveGitEvent(command)) {
          const use = list.uses.get(id);
          if (use) use.git = true;
          list.gitCalls.push({
            // The parser reads only the command of a tool input.
            line, id, input: { command }, completion: compactGitCompletion(list.early.get(id)?.completion),
            ts: timestamp || entry.created_at || 0,
            sourceId: id || entry.uuid || entry.id || `${entry._sourceHash || stableHash(JSON.stringify(entry))}:${index}`,
            cwd: entry.cwd, branchHint: entry.gitBranch,
          });
        }
        const early = list.early.get(id);
        if (early && list.uses.has(id)) foldToolResult(list, list.uses.get(id), early);
        list.early.delete(id);
      }
    } else if (Array.isArray(msg?.content)) {
      for (const block of msg.content) {
        const id = block.tool_use_id;
        if (block.type !== 'tool_result' || !id) continue;
        const use = list.uses.get(id);
        const completion = claudeToolCompletion(entry, block);
        const result = {
          line, id, completion, isError: block.is_error, virtual: entry.isVirtual,
          background: Boolean(block.toolUseResult?.backgroundTaskId || block.toolUseResult?.isAsync),
        };
        if (use) foldToolResult(list, use, result);
        if (msg.role !== 'user') continue;
        const index = use && !use.git ? -1 : list.gitCalls.findLastIndex(call => call.id === id);
        if (index >= 0) list.gitCalls[index] = { ...list.gitCalls[index], completion: compactGitCompletion(completion) };
        else if (!use) {
          list.early.delete(id);
          list.early.set(id, result);
          trimCache(list.early, 8);
        }
      }
    }
  };
}

// SV-2b — git events per tool call. A call's events are a function of its
// tool_use block, its paired tool_result block and the scan context, plus
// the observation state frozen per event id (a later repository scan can
// freeze a full sha or landed shas, which a re-parse picks up). The memo is
// keyed by the projected block and re-validated against that frozen state;
// a call whose repository is unresolved is re-parsed each time, as before
// (the repository may only exist once a pending `git init` has run).
function gitEventFrozenRefs(events) {
  return events.map(event => [event.id, frozenGitEventFields(event.id)]);
}

function gitEventFrozenRefsCurrent(refs) {
  return refs.every(([id, frozen]) => frozenGitEventFields(id) === frozen);
}

function createToolCallGitEventsReader() {
  const cache = new WeakMap();
  return function toolCallGitEvents(call, context, contextKey) {
    const cached = cache.get(call);
    if (cached?.contextKey === contextKey && gitEventFrozenRefsCurrent(cached.frozen)) return cached.events;
    const events = extractGitEventsFromCommandSource(call.input, {
      ...context, ts: call.ts, sourceId: call.sourceId,
      cwd: typeof call.cwd === 'string' && call.cwd ? call.cwd : undefined,
      branchHint: typeof call.branchHint === 'string' && call.branchHint ? call.branchHint : undefined,
      ...call.completion,
    });
    if (!events.some(event => event?.unresolved === true)) {
      cache.set(call, { contextKey, events, frozen: gitEventFrozenRefs(events) });
    }
    return events;
  };
}

function extractGitEventsFromCalls(gitCalls, context, contextKey, toolCallGitEvents) {
  const events = [];
  for (const call of gitCalls || []) {
    try { events.push(...toolCallGitEvents(call, context, contextKey)); } catch { /* skip malformed input */ }
  }
  return dedupeGitEvents(events, { scrubbed: true });
}

// ─── Crew, Workflow & Subagent Lineage Helpers ─────────────

function parseWorkflowJournalLines(text, journal) {
  for (const line of text.split('\n')) {
    let row;
    try { row = JSON.parse(line); } catch { continue; }
    const agentId = backgroundId(row?.agentId);
    if (!agentId) continue;
    if (row.type === 'started') {
      if (!journal.agents.has(agentId)) journal.agents.set(agentId, false);
      journal.phase = boundedMetaText(row.phase, 128) || journal.phase;
    } else if (row.type === 'result') {
      journal.agents.set(agentId, true);
    }
  }
}

// A workflow run whose process still runs (`hosted`) works until its end notice:
// its agents can think or build in silence for long. Without a process to ask,
// it works while its journal or an agent without a result does, and is given
// the active window to write its first row.
function summarizeWorkflowRun(journal, item, { ended, hosted, activeThresholdMs, now, isMemberWorking, getMemberTurn }) {
  const open = [...journal?.agents || []].flatMap(([id, done]) => (done ? [] : [id]));
  const recent = Boolean(journal) && now - journal.mtimeMs <= activeThresholdMs;
  const working = !ended && (hosted || recent || now - item.at <= activeThresholdMs
    || open.some(id => isMemberWorking(id)));
  if (!journal?.agents.size) return { working, progress: null };
  // An agent stopped, or closed by a provider error, never answers.
  const failed = ended ? open : open.filter((id) => {
    const turn = path.basename(id) === id ? getMemberTurn(id) : null;
    return turn?.interrupted === true || Boolean(turn?.apiError);
  });
  return {
    working,
    progress: working || recent ? {
      started: journal.agents.size,
      done: journal.agents.size - open.length,
      failed: failed.length,
      phase: journal.phase,
      at: journal.mtimeMs,
    } : null,
  };
}

/**
 * PV-2 — `backgroundPending` is `{ count, kinds, since }` for the background
 * work this session still waits on, else null. An agent or teammate counts
 * while it works (`crewMemberWorking`), a workflow while its run does; a shell
 * or watch counts for at most 30 minutes. `since` is when the oldest counted
 * item started. Agents and workflows run inside their lead's process, so those
 * launched before `processFloor` (see `crewProcessFloor`) died with it, and a
 * workflow launched since then runs on.
 *
 * `crewProgress` adds up the running workflows, or shows the one that ended
 * last for as long as its journal is recent.
 */
function summarizeCrew(items, { activeThresholdMs = 0, now = Date.now(), processFloor = 0, hosted = false, readWorkflowRun, isMemberWorking }) {
  const runs = [];
  const counted = items.filter((item) => {
    const ended = item.endedAt != null
      || (item.kind !== 'teammate' && item.at < processFloor);
    if (item.runId) {
      if (item.endedAt != null && now - item.endedAt > activeThresholdMs) return false;
      const run = readWorkflowRun(item, { ended, hosted: hosted && !ended });
      if (run?.progress) runs.push(run);
      return run?.working === true;
    }
    if (item.agentId) return !ended && isMemberWorking(item.agentId);
    return !ended && Number.isFinite(item.at) && now - item.at < BACKGROUND_SHELL_MAX_MS;
  });
  runs.sort((a, b) => b.progress.at - a.progress.at);
  const working = runs.filter(run => run.working);
  const shown = working.length ? working : runs.slice(0, 1);
  const total = field => shown.reduce((sum, run) => sum + run.progress[field], 0);
  const starts = counted.map(item => item.at).filter(Number.isFinite);
  return {
    backgroundPending: counted.length ? {
      count: counted.length,
      kinds: [...new Set(counted.map(item => item.kind))],
      since: starts.length ? Math.min(...starts) : null,
    } : null,
    crewProgress: shown.length ? {
      started: total('started'), done: total('done'), failed: total('failed'),
      phase: shown[0].progress.phase, source: 'workflow',
    } : null,
  };
}

// Positive evidence that a subagent stopped: the session that launched it was
// told so, or the process they shared is gone. Silence alone is never proof.
function isCrewItemEnded(crewItems, { agentId, workflowId, teamName, lastActivity, rootProcessFloor }) {
  const item = crewItems?.findLast(launch => (workflowId ? launch.runId === workflowId : launch.agentId === agentId));
  if (item?.endedAt != null && (workflowId || lastActivity <= item.endedAt + CREW_STOP_GRACE_MS)) return true;
  return !teamName && lastActivity < rootProcessFloor;
}

function parseSubAgentMeta(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  return {
    name: boundedMetaText(raw.name, 256),
    description: boundedMetaText(raw.description, 256),
    kind: boundedMetaText(raw.spawnedAgentType, 128) || boundedMetaText(raw.agentType, 128),
    teamName: boundedMetaText(raw.teamName, 256),
    color: boundedMetaText(raw.color, 32),
    parentAgentId: boundedMetaText(raw.parentAgentId, 256),
    toolUseId: boundedMetaText(raw.toolUseId, 256),
    workflowPhase: boundedMetaText(raw.workflowPhase, 128),
  };
}

function resolveSubAgentParentId(meta, agentId, availableNames, parents) {
  let parentAgentId = meta?.parentAgentId
    && path.basename(meta.parentAgentId) === meta.parentAgentId
    && availableNames.has(`agent-${meta.parentAgentId}.jsonl`)
    ? meta.parentAgentId
    : null;
  for (let id = parentAgentId; id; id = parents.get(id)) {
    if (id === agentId) {
      parentAgentId = null;
      break;
    }
  }
  if (parentAgentId) parents.set(agentId, parentAgentId);
  return parentAgentId;
}

function matchSubAgentLaunch({ meta, parentAgentId, agentLaunches, getParentLaunches, getFirstPromptHash }) {
  if (meta?.toolUseId) {
    const launches = parentAgentId ? getParentLaunches(parentAgentId) : agentLaunches;
    return launches.find(item => item.toolUseId === meta.toolUseId) || null;
  }
  if (!meta?.teamName) {
    // No launch id recorded: hash the first prompt against the
    // main thread's launches. A teammate's prompt, wrapped in a
    // <teammate-message>, never matches one.
    const hash = getFirstPromptHash();
    return hash ? agentLaunches.find(item => item.promptHash === hash) || null : null;
  }
  return null;
}

function mergeT3BackgroundPending(local, t3Delegates) {
  if (!t3Delegates || !t3Delegates.count) return local || null;
  if (!local) {
    return {
      count: t3Delegates.count,
      kinds: ['agent'],
      since: t3Delegates.since,
    };
  }
  const starts = [local.since, t3Delegates.since].filter(Number.isFinite);
  return {
    count: (local.count || 0) + t3Delegates.count,
    kinds: [...new Set([...(local.kinds || []), 'agent'])],
    since: starts.length ? Math.min(...starts) : null,
  };
}

function withT3Crew(crew, t3Delegates) {
  return {
    backgroundPending: mergeT3BackgroundPending(crew.backgroundPending, t3Delegates),
    crewProgress: crew.crewProgress || t3Delegates?.crewProgress || null,
  };
}

function applyT3Lineage(sessions, lineage) {
  if (!lineage || lineage.size === 0) return sessions;
  return sessions.map((session) => {
    if (!session?.sessionId || session.parentSessionId) return session;
    const link = lineage.get(session.sessionId.toLowerCase());
    if (!link) return session;
    const useRenamedTitle = link.titleRenamed && !session.userNamed && link.title;
    const resolvedName = useRenamedTitle
      ? link.title
      : (session.agentName || session.name || link.title || null);
    return {
      ...session,
      parentSessionId: link.parentSessionId,
      rootSessionId: session.rootSessionId || link.parentSessionId,
      agentType: 'sub-agent',
      subagentKind: 'delegate',
      name: resolvedName,
      agentName: resolvedName,
      userNamed: session.userNamed === true || Boolean(useRenamedTitle),
    };
  });
}

module.exports = {
  BACKGROUND_SHELL_MAX_MS,
  CREW_THINK_MAX_MS,
  foldBackgroundWork,
  foldAgentLaunches,
  cloneClaudeActivity,
  foldClaudeActivity,
  foldStartedCall,
  deriveClaudeTurnState,
  applyRegistryToTurnState,
  formatFinalMessage,
  createTranscriptList,
  cloneTranscriptList,
  createTranscriptListFolder,
  gitEventFrozenRefs,
  gitEventFrozenRefsCurrent,
  createToolCallGitEventsReader,
  extractGitEventsFromCalls,
  parseWorkflowJournalLines,
  summarizeWorkflowRun,
  summarizeCrew,
  isCrewItemEnded,
  parseSubAgentMeta,
  resolveSubAgentParentId,
  matchSubAgentLaunch,
  withT3Crew,
  applyT3Lineage,
};
