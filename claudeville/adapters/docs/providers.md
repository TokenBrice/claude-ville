# Provider Adapter Internals and Mini-Fixtures

Per-provider storage layouts, parsing nuances, liveness/lineage rules, security models, and minimal fixture shapes for every adapter registered in `claudeville/adapters/index.js`. For the shared adapter contract, wire schema, git extraction, token normalization, and environment variables, see [`../README.md`](../README.md).

## Claude

**Store:** `~/.claude/` (history, projects, session registry, teams, tasks, subagents, workflow subagents).
**Adapter:** `claude.js` (also exports `claudeTranscript` path-based readers reused by `glm.js`).

### Registry presence and process liveness

On Linux, Claude main sessions read `~/.claude/sessions/<pid>.json`. The filename, PID, and process start ticks must agree. A live process keeps a quiet main present whatever its state (`busy`, a recognized `waiting`, or `idle` at the prompt), at cold start too; it departs when the process exits. An `idle` record also settles an ambiguous turn, and one left open by a call that only logged its start or began before the process did. The adapter checks the process independently of file updates. Claude Code removes the PID file as it quits: a file last seen with a live process is followed until that process is gone, and the observed exit is retained for the active window.

Malformed records, unavailable process identity, or a status superseded by transcript evidence yield no lifecycle signal. Registry waits publish only `approval`, `plan_review`, or `question`. The transcript supplies recorded tools and inputs. Alongside a newer registry observation, a compatible pending hook can supply redacted `promptDetail` and mirror a real pending call into `lastTool` and `lastToolInput`.

### Subagents, workflows, and transcript filtering

Subagent files at `~/.claude/projects/<encoded-project>/<sessionId>/subagents/agent-<id>.jsonl` sit in one flat directory per main session, nested helpers included. Each `agent-<id>.meta.json` names its launch: `toolUseId` is the launching `Agent` call, matched in the launching transcript (the main thread's, or the agent's that `parentAgentId` names), with `spawnDepth` beside them; a teammate's meta carries neither id. A child whose meta records no `toolUseId` (and is no teammate) falls back to hashing its first prompt against the main thread's launches, memoized per file identity (`claude/nested-*.jsonl`). Meta files are size-capped and malformed metadata is ignored.

Only `user` and `assistant` records are turns: `api-request-blob` copies of API messages (a `message.role`, no timestamp, and in subagent files no `isSidechain`) and `api-request`/`api-request-shape` bookkeeping lines never contribute a message (`claude/api-request-blob*.jsonl`).

Workflow tool sub-agents use the same JSONL schema one level deeper, grouped per run id: `~/.claude/projects/<encoded-project>/<sessionId>/subagents/workflows/<wfRunId>/agent-<id>.jsonl`, each with an `agent-<id>.meta.json` sidecar whose `description` and `workflowPhase` supply the label and phase. `journal.jsonl` beside them logs each agent's `started` and `result` rows (feeding `crewProgress`). The workflow name comes from `<sessionId>/workflows/scripts/<workflowName>-<wfRunId>.js`. The adapter tags these sessions `agentType: 'workflow-subagent'` with `workflowId` / `workflowName` / `workflowPhase`, names them by label, and keeps a quiet orchestrator parent active off its (possibly nested) children's mtimes.

### Turn state, wrappers, and background work

- **Wrappers:** While `pendingTool` is `REPL` or `Poll`, `script` exposes `{ tool, description, since }` (Poll inherits the latest REPL description from the same turn) while `lastTool` / `lastToolInput` retain the newest inner call.
- **Closure & pending starts:** A turn closes on an answered non-error `StructuredOutput` call or `[Request interrupted by user]`. `call-started` rows count as pending calls until the tool row or result arrives. A helper stopped mid-call reads `awaiting_input` once its workflow or `Agent` launch ends or its lead's process is gone.
- **Background work (`backgroundPending`):** Folded over the full transcript aggregate for async `Agent`/`SendMessage` (`'agent'`), `Workflow` (`'workflow'`), teammates (`'teammate'`), `run_in_background` Bash (`'bash'`), and Monitor watches (`'monitor'`). Starts close on `<task-notification>` quoting their task/agent/tool-use id with a status or on `TaskStop` (a Monitor `<event>` without a status does not close). An agent/teammate counts while its transcript is active (up to 30 min silence inside one open tool call, 5 min in an open turn between calls; closed turns stop once quiet). A workflow launched by a live registry process counts until its end notice; otherwise it tracks its journal or unanswered helpers. Launches predating the lead's registry `startedAt` or process exit do not count. Shells and watches cap at 30 min. Harness background MCP calls (whose task id appears only in free result text) are not tracked.
- **Command results:** `tool_result` blocks paired with `tool_use` inside the cached tail (`getClaudeToolResults`). Wrapper tools and flag-only virtual successes of non-shell tools are omitted; failures take priority in a tied burst. Only explicit `is_error` publishes a record (`Exit code N` -> `exitCodeSource: 'exit'`; boolean without code -> `'flag'`). Background commands, async agent launches, interrupted, and user-rejected calls publish nothing.
- **Usage & cost:** Claude memoizes derived fields per file identity and folds only appended bytes when dev/ino and the tail guard match. Usage counts each recent message id once, skips virtual records/stub models, and prices `cacheCreate1h` at 2× input rate. `cost-state` sets `cost.source: 'provider'` (then `'mixed'` on subsequent usage) and `cost.includesSubagents: true` when subagents exist; if a crashed process drops `cost-state` more than 2% below lead usage + `crewCost`, `cost.availability: 'partial'` replaces `includesSubagents`.
- **Naming:** `userNamed: true` when `~/.claude/sessions/<pid>.json` has `nameSource: 'user'` or a T3 Code/Hobotnica-launched session (`entrypoint: 't3-code' | 'hobotnica'`) has `titleRenamed: true` in its harness DB.

### Mini-fixture — `~/.claude/history.jsonl`

```jsonc
// shape only — fields the adapter reads
{
  "sessionId": "8c8a3b4e-1f29-4a6b-9d31-7e0b3a2f9cda",
  "agentId": null,
  "agentType": "main",
  "model": "claude-sonnet-4-5",
  "project": "/Users/me/Documents/git/claude-ville",
  "timestamp": 1737567890123,
  "display": "Refactor the build script."
}
```

## Codex

**Store:** `~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl`, `~/.codex/session_index.jsonl`, and optional `~/.local/state/codex-cc-mcp/journal.jsonl` (`CLAUDEVILLE_CODEX_STATE_DIR` / `CODEX_CC_STATE_DIR`).
**Adapter:** `codex.js` (prefix `codex-`).

### Discovery, turn tracking, and context windows

The adapter reads `session_meta` from the opening metadata lines, prefers `session_index.jsonl` `thread_name` (falling back to `agent_nickname`), and reads tools/messages/usage from the last 50–500 lines. Discovery sweeps cap at `CLAUDEVILLE_CODEX_ROLLOUT_FILE_CAP` (`100000`).

Current turn state comes from the rollout itself (`readTurnTracker`, PV-10/PV-6): a cold scan back-scans to the newest `task_started` (up to 32 MB), and later scans fold only appended bytes (both cached by file identity). A restart therefore never misreads a long turn as done, and an open `request_user_input_async` (`openQuestion: { since, count }`) survives tail rollover until a `<send_user_message_question_reply`, any later user message, or turn end clears it. `lastTurnDurationMs` comes from `task_complete.duration_ms` or `task_started` -> completion and clears on a new `task_started` or `turn_aborted` (RG-4).

Before a rollout's first `token_count`, `contextWindowMax` borrows the window its model last reported in another rollout (PV-14: e.g. `gpt-6-astra` 258,400, `gpt-6.1-sol` 475,000), not the registry's 1.05M; detail reads borrow it for the head model without recording one. `output_tokens` already includes `reasoning_output_tokens`, so Codex sets `reasoningInOutput: true` to avoid double pricing.

### Account quota and MCP fleet lineage

- **Quota (SV-6, PV-7, SG-3):** Parsed from `token_count.rate_limits` in the 500-line token window (`primary`/`secondary` windows, `credits.balance` decimal string, `rate_limit_reached_type`). Keeps the newest observation per `session_meta.creator_account_id` and up to two timestamp-ordered balance readings per account and `limit_id` (conflicting balances at one timestamp or unlimited readings break comparison). First scan checks up to eight recent rollout tails even when no sessions are live. `getRateLimitObservation()` feeds `services/usageQuota.js` for `/api/usage.codex`; account and limit IDs stay private.
- **MCP journal (`codex-cc-mcp`):** Reads the last 4 MiB / 8,000 lines of `journal.jsonl` with guarded append cursors (`lib/mcpJournal.js`). A finish names the thread directly; an unfinished job without a thread id inspects the opening `thread.started` event in the first 4 KiB of its events file. Matching rollouts take `subagentKind: 'mcp'`, the job label as `agentName`, terminal error status, and `parentSessionId` from a Claude launch result or verified owner process chain (confirmed links stay cached in memory after the lead exits). `headless: true` when `session_meta.source` is `'exec'` or `'mcp'` (and on spawned children inheriting it).
- **Command results:** `item_completed` records of type `CommandExecution` (argv `[".../bash", "-lc", "<script>"]`, summarized past `cd <dir> &&`). Missing `exit_code` on an interrupted command leaves `exitCode: null`. `agentPath` (e.g. `'/root/composition'`) exposes its final segment as a chat alias for `send_message`.

### Mini-fixture — `rollout-*.jsonl` and `session_index.jsonl`

```jsonc
// rollout-*.jsonl — fields the adapter reads
{"type":"session_meta","payload":{"id":"thr_01J9X...","cwd":"/Users/me/code/proj","model":"gpt-5","agent_nickname":"plan-bot","agent_role":"main","creator_account_id":"acct_1"}}
{"type":"turn_context","payload":{"model":"gpt-5","effort":"medium"}}
{"type":"response_item","payload":{"type":"function_call","name":"shell","arguments":"{\"command\":\"ls\"}"}}
{"type":"response_item","payload":{"type":"message","role":"assistant","content":[{"type":"output_text","text":"Done."}]}}
{"type":"event_msg","payload":{"type":"token_count","info":{"total_token_usage":{"input_tokens":12000,"output_tokens":340,"cached_input_tokens":8000},"last_token_usage":{"total_tokens":420},"model_context_window":200000},"rate_limits":{"primary":{"used_percent":100.0,"window_minutes":10080,"resets_at":1793600373},"secondary":null,"credits":{"has_credits":true,"unlimited":false,"balance":"2510.33"},"rate_limit_reached_type":null}}}

// ~/.codex/session_index.jsonl
{"id":"thr_01J9X...","thread_name":"plan-bot","updated_at":"2026-05-19T11:30:51.337Z"}
```

## Gemini

**Store:** `~/.gemini/tmp/<project_hash>/chats/session-*.jsonl` (current record log) and `session-*.json` (older CLIs).
**Adapter:** `gemini.js` (prefix `gemini-`).

- Reverses `projectHash` (`sha256(cwd)`) against known candidate directories (returns `project: null` on miss). Supplies JSON `sessionId` as `sourceSessionId` for hook keying.
- A pending `ask_user` or `exit_plan_mode` call sets `waitReason`; a batch of tool calls that were all cancelled closes the turn. Plain replies emit no end marker, approval prompt, or API error in the CLI log, so those remain unreported (`turnState: 'unknown'` on text alone).
- Publishes no `lastResults` and no completion outcomes on `gitEvents`.

### Mini-fixture — `session-*.json`

```jsonc
// shape only — fields the adapter reads
{
  "sessionId": "8b3e1c92-...",
  "projectHash": "1f2c…",
  "messages": [
    { "type": "user", "content": "hello" },
    {
      "type": "gemini",
      "model": "gemini-2.5-flash",
      "content": "hi!",
      "toolCalls": [{ "name": "run_shell_command", "args": { "command": "ls" } }],
      "tokens": { "input": 200, "output": 12 },
      "timestamp": "2025-01-22T10:30:00.000Z"
    },
    { "type": "info", "content": "context loaded" }
  ]
}
```

## Antigravity

**Store:** `~/.gemini/antigravity-cli/` (plus best-effort `~/.gemini/antigravity/`, `~/.gemini/antigravity-ide/`, T3 Code `~/.t3/userdata/providers/antigravity/<instance>/antigravity-acp/`, and Hobotnica `$HOBOTNICA_HOME/userdata/providers/antigravity/<instance>/antigravity-acp/` and `$HOBOTNICA_HOME/providers/antigravity/<instance>/antigravity-acp/`, defaulting `$HOBOTNICA_HOME` to `~/.local/share/hobotnica`; or exclusively `CLAUDEVILLE_ANTIGRAVITY_DIR`).
**Adapter:** `antigravity.js` (prefix `antigravity-`).

### Files, liveness, and lineage

Reads `brain/<conversation-id>/.system_generated/logs/transcript.jsonl` (falling back to `transcript_full.jsonl`), `history.jsonl`, `annotations/<conversation-id>.pbtxt` (explicit `/rename` titles only), `cache/last_conversations.json`, `cache/conversation_metadata.json` (`is_internal` spawned agents stay visible), and `settings.json`.

- **Step extraction:** Compact `transcript.jsonl` JSON-quotes leaf values inside `tool_calls[].args` and the adapter unwraps them. `PLANNER_RESPONSE` supplies model/effort (`gemini-4-carbon-high`, `Gemini 4 Carbon (High)`, `gemini-pro-orchestrator-neon`, etc.), uncached input + cache-read + output tokens, thinking, and tool calls. In Orchestrator mode, the session keeps its planner model (`gemini-pro-orchestrator-<planner>`) while executor steps report `gemini-flash-worker-agy`. Token totals sum the whole transcript incrementally (at most 8 MB appended per scan; resets on replace/truncation; holds the last complete total while catching up).
- **Lifecycle & errors:** Extracts `workingSet`, `lastResults`, `gitEvents`, `toolSummary` intent dialogue, `ask_question` waits, `send_message`/`post_message` edges, trailing `ERROR_MESSAGE` `apiError` (`rate_limit` / `stream_error` / `api_error`), and `/exit` or `/quit` `sessionEndedAt` (`/clear` does not end a conversation).
- **Presence liveness:** A conversation whose `presence/<conversation-id>.lock` is held by a live `agy` process (Linux `/proc/locks`) stays active past the activity window (including idle at prompt). A swarm or subagent member of a held lead (which holds no lock of its own) stays active while its turn is open or a background `run_command` task it started has not reported `Task id "…" finished` / `was canceled` (at most 60 minutes).
- **Background work:** Counts open linked subagent/swarm conversations (`kinds: ['agent']`) and unfinished background `run_command` tasks while a live `agy` process holds the lead (`kinds: ['bash']`, max 60 min).
- **Lineage & naming:** Parses `invoke_subagent`, `run_workflow` (emits `workflowName` without `workflowId`), and `swarm` `add` (`subagentKind: 'swarm'`). For T3 Code or Hobotnica delegates (`delegate_task`), queries the harness's `statev2.sqlite` read-only via `node:sqlite` (`t3code.js`, keeping Hobotnica roots scoped to `$HOBOTNICA_HOME/userdata/statev2.sqlite` without touching stock `~/.t3/userdata/statev2.sqlite`): maps `nativeThreadId` -> thread `lineage.parentThreadId` -> parent session id (`<claudeUuid>` or `antigravity-<id>`), tagging `agentType: 'sub-agent'`, `subagentKind: 'delegate'`, and task title as `agentName` (cached once found). Threads with `titleRenamed: true` (re-read every scan) set `agentName` and `userNamed: true`.
- **Fixtures:** `scripts/adapters/fixtures/antigravity/carbon-parent.jsonl`, `neon-subagent.jsonl`.

### Mini-fixture — `transcript.jsonl`

```jsonc
// shape only — fields the adapter reads
{"step_index":0,"type":"USER_INPUT","status":"DONE","created_at":"2026-11-20T19:45:00Z","content":"<USER_REQUEST>\nShip the fix.\n</USER_REQUEST>"}
{"step_index":1,"type":"PLANNER_RESPONSE","status":"DONE","created_at":"2026-11-20T19:45:05Z","model":"gemini-4-carbon-high","input_tokens":12000,"cache_read_tokens":4000,"output_tokens":600,"thinking":"Inspecting the repo.","tool_calls":[{"name":"read_file","args":{"Path":"\"/repo/README.md\"","StartLine":"1","EndLine":"80"}}]}
{"step_index":2,"type":"GENERIC","status":"ERROR","created_at":"2026-11-20T19:45:09Z","content":"Command exited with code 1.\n\nCommand output:\nMissing script: lint"}
```

## Kimi

**Store:** Legacy `~/.kimi/sessions/<project_hash>/<session_uuid>/wire.jsonl` + `~/.kimi/kimi.json` + `state.json`; Kimi Code `~/.kimi-code/sessions/<workspace>/<session_uuid>/agents/<agent>/wire.jsonl` + `~/.kimi-code/session_index.jsonl` + `state.json`.
**Adapter:** `kimi.js` (prefix `kimi-`).

### Kimi Code resolution, lineage, and outcomes

- **Project resolution:** Matches both persisted `sessionId` and root-validated `sessionDir`/basename keys in `session_index.jsonl`, falling back to `state.json` `workDir`, then agent `homedir` (older layouts only), then `config.update.cwd`. Index fallback rescans are bounded by `CLAUDEVILLE_KIMI_INDEX_FALLBACK_MAX_{BYTES,LINES,MS}` (2 MiB / 8,192 lines / 20 ms).
- **Subagents:** Scans every `agents/<agent>/wire.jsonl` (`main` is primary; others become `sub-agent`). Nested lineage uses `state.json` `agents.<agent>.parentAgentId` when active, else the main session. If child wires are active while `main` is stale/absent, the parent stays visible with child activity and detail lookups fall back to the newest child wire.
- **Models & outcomes (RG-2):** `config.update.modelAlias` supplies early model/context before `usage.record`; token fields accept camelCase or snake_case. `tool.result` pairs back by `toolCallId`/`uuid`/aliases: numeric exit fields set `exitCodeSource: 'exit'`, bare `isError`/`is_error`/`error` flags set `'flag'` (no invented exit 0/1), and output-only results publish nothing.
- **Legacy `~/.kimi/`:** Reverses project hashes from `~/.kimi/kimi.json` and common local directories, reads `state.json` for title, and carries no completion outcomes.

### Mini-fixtures — Kimi legacy and Kimi Code

```jsonc
// ~/.kimi/sessions/<project_hash>/<session_uuid>/wire.jsonl
{"timestamp":1737567890,"message":{"type":"ToolCall","payload":{"function":{"name":"Shell","arguments":"{\"command\":\"ls\"}"}}}}
{"timestamp":1737567891,"message":{"type":"ContentPart","payload":{"type":"text","text":"Done."}}}
{"timestamp":1737567892,"message":{"type":"StatusUpdate","payload":{"token_usage":{"input_other":100,"output":20,"input_cache_read":50,"input_cache_creation":0},"context_tokens":170,"max_context_tokens":262144}}}

// ~/.kimi-code/sessions/<workspace>/<session_uuid>/agents/<agent>/wire.jsonl
{"type":"context.append_loop_event","time":1737567890000,"event":{"type":"tool.call","name":"Bash","toolCallId":"call_123","args":{"command":"ls"}}}
{"type":"context.append_loop_event","time":1737567890500,"event":{"type":"tool.result","toolCallId":"call_123","result":{"output":"ok"}}}
{"type":"context.append_loop_event","time":1737567891000,"event":{"type":"content.part","part":{"type":"text","text":"Done."}}}
{"type":"context.append_message","time":1737567891500,"message":{"role":"user","content":[{"type":"text","text":"Continue."}]}}
{"type":"config.update","time":1737567891750,"cwd":"/repo/path","modelAlias":"kimi-code/kimi-for-coding","thinkingLevel":"high"}
{"type":"usage.record","time":1737567892000,"model":"kimi-code/kimi-for-coding","usage":{"inputOther":100,"output":20,"inputCacheRead":50,"inputCacheCreation":0}}
```

## OMP

**Store:** `~/.omp/agent/sessions/<project>/<timestamp>_<uuid>.jsonl` and sibling nested-agent files `<project>/<timestamp>_<uuid>/<agent-name>.jsonl`.
**Adapter:** `omp.js` (prefix `omp-`).

- **Parsing & identity:** `underlyingProvider` comes from `model_change` (`zai/glm-5.3`) and assistant `message.provider` (bare `glm-5.3` also resolves). `thinking_level_change` sets `reasoningEffort`; `custom.session_exit` sets `sessionEndedAt`; `stopReason: 'error'` sets `apiError` (`'aborted'` closes the turn without error); `arguments.i` feeds `dialogue`; `todo` tool calls fold with phases; system-reminder/advisory XML blocks are ignored in `lastPrompt`. Reads first 32 and last 2,500 lines (5,000 for details).
- **Working set:** Uses observed `read`/`write` `arguments.path` and successful `edit` `details.perFileResults[].path` (stripping read selectors, excluding URIs/devices/archives/directories). Retains latest 64 observations, emits up to 16 distinct canonical paths newest first (`source: 'transcript'`, project-relative inside project, `~/` elsewhere). Fixture: `scripts/adapters/fixtures/omp/working-set.jsonl`.
- **Command results:** Pairs `toolResult` with `toolCall` id in the tail; explicit `isError` maps to exit `1`/`0` (`exitCodeSource: 'flag'`); absent flag leaves `exitCode: null`. `gitEvents` carry no completion outcomes (`confidence: 0.85`).
- **Topology & caching:** Tracks up to 4,096 transcripts across 4,096 directories, visiting newest `<timestamp>_` trees first so live sessions are never evicted. Verified detail id-to-path mappings persist and revalidate on use; cold lookup reads headers only (cap 512 files / 2 MiB, 4 KiB per file). Signature-keyed reduced state caps at 512 entries / 32 MiB (timeless facts only; dialogue freshness and turn presentation derive each pass). Concurrent append changes retry once, then defer without degrading the provider. `/api/perf` reports reduced-cache, header-discovery, cold-metadata, and actual bytes-read metrics.

### Mini-fixture — `<timestamp>_<uuid>.jsonl`

```jsonc
// shape only — fields the adapter reads
{"type":"session","id":"0f6c2a9e-...","cwd":"/Users/me/code/proj","title":"Refactor","timestamp":"2026-09-01T12:00:00.000Z"}
{"type":"model_change","model":"zai/glm-5.3"}
{"type":"thinking_level_change","thinkingLevel":"high"}
{"type":"message","timestamp":"2026-09-01T12:00:01.000Z","message":{"role":"user","content":[{"type":"text","text":"Fix the parser."}]}}
{"type":"message","message":{"role":"assistant","provider":"zai","model":"glm-5.3","timestamp":1788264002000,"usage":{"input":1200,"output":80,"cacheRead":4000},"content":[{"type":"thinking","thinking":"..."},{"type":"toolCall","id":"call-1","name":"read","arguments":{"path":"src/parser.js","i":"Reading parser"}}]}}
{"type":"message","message":{"role":"toolResult","toolCallId":"call-1","toolName":"read","isError":false,"content":[]}}
{"type":"custom","customType":"session_exit"}
```

## Grok

**Store:** `~/.grok/sessions/<url-encoded-cwd>/<session-id>/` (`summary.json`, `updates.jsonl`, `chat_history.jsonl`, `events.jsonl`); optional `~/.grok/active_sessions.json`.
**Adapter:** `grok.js` (prefix `grok-`).

- Uses `summary.json` for model, title, and activity; prefers `updates.jsonl` for live tools/chunks and falls back to `chat_history.jsonl`.
- `turn_completed` closes a turn; a later prompt, chunk, or tool call reopens it; message chunks alone do not assert completion. `events.jsonl` tail adds unresolved `permission_requested` (approval wait) and `turn_ended` (closes turn; `outcome: 'error'` sets `apiError`).
- Maps ACP `_meta.totalTokens` to `tokenUsage.contextWindow` only (`availability: 'unavailable'` for billable tokens). Publishes no `lastResults` and no completion outcomes on `gitEvents`.
- Resolves T3 Code / Hobotnica parent lineage and renamed titles via `readT3Lineage('grok', …)`.

### Mini-fixture — `summary.json`, `updates.jsonl`, `chat_history.jsonl`

```jsonc
// summary.json
{
  "info": { "id": "019f46ac-...", "cwd": "/Users/me/code/proj" },
  "session_summary": "Implement the feature",
  "generated_title": "Implement the feature",
  "current_model_id": "grok-4.5",
  "agent_name": "grok-build-plan",
  "reasoning_effort": "high",
  "created_at": "2026-07-09T11:38:44.476Z",
  "updated_at": "2026-07-09T11:42:08.151Z",
  "last_active_at": "2026-07-09T11:42:08.151Z"
}

// updates.jsonl
{"timestamp":1783597308,"method":"session/update","params":{"sessionId":"019f46ac-...","update":{"sessionUpdate":"tool_call","toolCallId":"call-1","title":"run_terminal_command","rawInput":{"command":"ls"}},"_meta":{"totalTokens":12000}}}
{"timestamp":1783597309,"method":"session/update","params":{"update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"Done."}}}}

// chat_history.jsonl
{"type":"user","content":[{"type":"text","text":"Hello"}]}
{"type":"assistant","tool_calls":[{"id":"call-1","name":"run_terminal_command","arguments":"{\"command\":\"ls\"}"}],"model_id":"grok-4.5","reasoning_effort":"high"}
{"type":"tool_result","tool_call_id":"call-1","content":"..."}
```

## OpenCode

**Store:** `~/.local/share/opencode/opencode.db` (`CLAUDEVILLE_OPENCODE_DB` / `CLAUDEVILLE_OPENCODE_STATE_DIR` / `CLAUDEVILLE_OPENCODE_CONFIG_DIR`).
**Adapter:** `opencode.js` (prefix `opencode-`).

- Opens `opencode.db` strictly read-only via built-in `node:sqlite` with persistent connection, prepared statements, and change watermarks (`t3StateDb.js`); never writes, migrates, checkpoints, or vacuums.
- DeepSeek-backed sessions keep `provider: 'opencode'` with `model: 'deepseek/<model-id>'`.
- Stores `tokens_reasoning` separately from `tokens_output` (`reasoningInOutput: false`), priced at the model's output rate.
- Tool parts with numeric `state.metadata.exit` feed `lastResults` (`exitCodeSource: 'exit'`) and `gitEvents` outcomes. A newest message with `error` closes the turn and sets `apiError` (except `MessageAbortedError`).

### Mini-fixture — `opencode.db` session row and `part.data`

```jsonc
// session row
{
  "id": "ses_123",
  "parent_id": null,
  "directory": "/Users/me/code/proj",
  "title": "Review data",
  "agent": "build",
  "model": "{\"id\":\"deepseek-v4-pro\",\"providerID\":\"deepseek\"}",
  "tokens_input": 1200,
  "tokens_output": 300,
  "tokens_cache_read": 40000,
  "tokens_cache_write": 0,
  "time_updated": 1737567890123
}

// part.data
{"type":"tool","tool":"bash","state":{"status":"completed","input":{"command":"git commit -m init"},"metadata":{"exit":0}}}
{"type":"text","text":"Done.","time":{"start":1737567890123,"end":1737567891123}}
```

## DeepSeek MCP

**Store:** `~/.local/state/deepseek-cc-mcp/` (`CLAUDEVILLE_DEEPSEEK_STATE_DIR` / `DEEPSEEK_CC_STATE_DIR`).
**Adapter:** `deepseek.js` (prefix `deepseek-`).

- Folds `journal.jsonl` (~4,000-job tail plus guarded append cursor via `lib/mcpJournal.js`) into threads; one thread is one villager (`subagentKind: 'mcp'`, `continue` jobs resume it). Detail responses return up to 3 `jobs` (newest first) even before a transcript exists.
- **Turn & liveness:** `jobs/<job_id>/transcript.jsonl` supplies tools, tokens, and in-flight calls (first unlogged call of the last model record is `tool_pending`). A `finished` record closes the turn (`failed`/`timeout`/`crashed` set `apiError`, `duration_s` sets `lastTurnDurationMs`). An unfinished job whose owner process is gone (`mcpJobOwnerAlive`: PID + `/proc` start ticks) is `unknown`; a live one stays listed however long it is silent.
- **Speech & file safety:** Last assistant `reasoning_content` or `content` is read from the tail of `threads/<thread_id>.json` (never opened above 64 MiB) using descriptor-validating open (`O_NONBLOCK` + `O_NOFOLLOW`, re-validating `dev`/`ino` against `lstat`; rejection drops speech only). Journal folds re-check resolved path and inode. Job transcripts and `jobs/<job_id>/mission.txt` fallback prompts use an `lstat` regular-file check before non-blocking bounded readers (accepted because agents run under bwrap with the state dir masked read-only).
- **Cost & omissions:** Uses server-reported `cost_usd` (`cost.source: 'provider'`, reflecting off-peak half pricing). Emits no `gitEvents`, `lastResults`, or `workingSet` (the transcript keeps only 200-char briefs and `ok`). Parent lineage resolves via Claude launch result or verified owner process chain.
- **Fixture:** `scripts/adapters/fixtures/deepseek/`.

### Mini-fixture — `journal.jsonl`, `transcript.jsonl`, `threads/<id>.json`

```jsonc
// journal.jsonl
{"ts":1737567890000,"event":"started","job_id":"ds_fixture_00000001","session_id":"dsth_fixture_00000001","model":"deepseek-flash","effort":"high","cwd":"/repo/proj","label":"lane-a"}

// jobs/<job_id>/transcript.jsonl
{"t_ms":1000,"type":"model","turn":1,"finish":"tool_calls","prompt_tokens":600,"cache_hit":500,"output_tokens":30,"reasoning_tokens":10,"tools":["Read"],"cost_usd":0.005}
{"t_ms":1100,"type":"tool","name":"Read","args":"/repo/proj/src/fixture.js","ok":true,"result_chars":120,"ms":4}

// threads/<thread_id>.json
{"version":1,"thread_id":"dsth_fixture_00000001","model":"deepseek-flash","effort":"max","cwd":"/repo/proj","messages":[{"role":"user","content":"Summarize the fixture."},{"role":"assistant","content":"","reasoning_content":"…","tool_calls":[{"id":"call_1","type":"function","function":{"name":"Read","arguments":"{\"file_path\":\"/repo/proj/src/fixture.js\"}"}}]}]}
```

## GLM MCP and ACP

**Store:** `~/.local/state/glm-cc-mcp/` (`CLAUDEVILLE_GLM_STATE_DIR` / `GLM_CC_STATE_DIR`), standalone ACP `~/.local/state/glm-acp-agent/sessions/<sessionId>.json` (`CLAUDEVILLE_GLM_ACP_SESSION_DIR`), plus T3 Code / Hobotnica ACP GLM runs via `lib/t3GlmProjection.js`.
**Adapter:** `glm.js` (prefix `zai-`, `provider: 'zai'`).

### MCP state, security model, and journal cursors

`glm-cc-mcp` runs each agent as headless Claude Code (`claude -p` against z.AI's Anthropic-compatible endpoint) with a private `CLAUDE_CONFIG_DIR` inside `threads/<thread_id>/home/`. `threads/<thread_id>.json` names the Claude session and cwd, locating the transcript at `threads/<thread_id>/home/projects/<encoded-cwd>/<claude_session>.jsonl`. Sessions are `headless: true`, `subagentKind: 'mcp'`, and priced via registry estimates (Claude Code's `cost-state` is dropped because Claude Code does not know GLM pricing). Detail responses include up to 3 `jobs`.

- **Security model:** Everything outside `threads/<id>/home/` is server-written and trusted; `home/` is writable by the jailed agent and untrusted. Thread metadata is read with `lstat` (no symlinks), regular files only, ≤ 64 KiB, `O_NONBLOCK`. Transcripts go through `claudeTranscript` (`claude.js`) only as validated targets: exact expected path under the resolved state root (any symlink fails), `lstat` regular file, and every read bracketed by a `dev`/`ino` check against the validated identity — any mismatch fails closed, drops the result, purges every Claude cache entry for that path, and blocks pending async scans from publishing. Targets revalidate every scan. **Accepted residual risk:** an attacker swapping the transcript aside and restoring the real file inside the reader's single open wins that race for local display until the file next changes; every rejected read is purged and unpublished.
- **Lifecycle & journal cursors (`lib/mcpJournal.js`):** Each fold consumes the bounded tail (~4,000 jobs) plus appended bytes via a guarded byte-offset cursor (bounded per fold; rotation, truncation, or prefix rewrite invalidates offsets and replays from start). Unfinished live-server jobs and in-window completions are retained across tail rolls; expired jobs are rejected before reading metadata or transcripts. `finished`/`cancelled` closes the turn (`failed`/`timeout`/`crashed` set `apiError`); a dead owner (`mcpJobOwnerAlive`) yields `unknown`; a live job uses Claude's transcript turn state (or `working` before first answer).
- **Standalone ACP & T3/Hobotnica:** Standalone ACP files with only system messages (empty capability probes) are skipped; `thoughtLevel` supplies `reasoningEffort`. T3/Hobotnica ACP GLM threads project through `lib/t3GlmProjection.js` (supporting both T3 `default_provider`/`active_provider_thread_id` and Hobotnica `provider_instance_id`/`activeProviderThreadId`; missing both sets `degraded` with `errorCode: 'UNRECOGNIZED_SCHEMA'`).
- **Fixture:** `scripts/adapters/fixtures/glm/`.

### Mini-fixture — MCP state and standalone ACP JSON

```jsonc
// MCP state — journal.jsonl, threads/<thread_id>.json, and per-thread Claude transcript
{"ts":1737567890000,"event":"started","job_id":"glm_fixture_00000001","session_id":"glmth_fixture_00000001","model":"glm-5.3-flash","effort":"high","cwd":"/repo/proj","label":"lane-a"}
{"thread_id":"glmth_fixture_00000001","claude_session":"11111111-1111-4111-8111-111111111111","cwd":"/repo/proj","model":"glm-5.3","effort":"max"}
{"type":"user","sessionId":"11111111-1111-4111-8111-111111111111","cwd":"/repo/proj","timestamp":"2026-11-19T10:00:00Z","message":{"role":"user","content":"Read the README."}}
{"type":"assistant","sessionId":"11111111-1111-4111-8111-111111111111","cwd":"/repo/proj","timestamp":"2026-11-19T10:00:01Z","message":{"id":"msg_a1","role":"assistant","model":"glm-5.3-flash","content":[{"type":"tool_use","id":"call_read","name":"Read","input":{"file_path":"/repo/proj/README.md"}}],"stop_reason":"tool_use","usage":{"input_tokens":100,"cache_read_input_tokens":0,"cache_creation_input_tokens":0,"output_tokens":20}}}

// standalone ACP session JSON
{"sessionId":"aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee","title":"Review the fixture","model":"glm-5.4","thoughtLevel":"high","cwd":"/repo/proj","updatedAt":"2026-11-19T10:00:00Z","messages":[{"role":"user","content":"Review the fixture."},{"role":"assistant","content":"Done.","reasoning_content":"Checking.","tool_calls":[{"id":"call-1","function":{"name":"run_command","arguments":{"command":"git status"}}}]},{"role":"tool","tool_call_id":"call-1","content":"Exit code: 0\nclean"}]}
```
