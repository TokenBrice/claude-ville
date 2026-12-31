# Provider Adapters

Read-only readers that pull active session data from local CLI and MCP provider stores and normalize it into one wire shape for ClaudeVille. The server (`claudeville/server.js`) and application layer never touch provider files directly; they go through `adapters/index.js`. Adapters never write to provider stores.

For per-provider storage internals, liveness/lineage nuances, security models, and mini-fixtures, see [`docs/providers.md`](docs/providers.md).

## Provider sources

| Adapter | Provider id | Prefix | Source store | Details |
| --- | --- | --- | --- | --- |
| `claude.js` | `'claude'` | raw uuid / `subagent-` | `~/.claude/` (history, projects, registry, teams, tasks, subagents, workflows) | [Claude](docs/providers.md#claude) |
| `codex.js` | `'codex'` | `codex-` | `~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl`, `session_index.jsonl`, `codex-cc-mcp` | [Codex](docs/providers.md#codex) |
| `gemini.js` | `'gemini'` | `gemini-` | `~/.gemini/tmp/<project_hash>/chats/session-*.jsonl` and legacy `.json` | [Gemini](docs/providers.md#gemini) |
| `antigravity.js` | `'antigravity'` | `antigravity-` | `~/.gemini/antigravity-cli/`, T3/Hobotnica `antigravity-acp/` roots (`CLAUDEVILLE_ANTIGRAVITY_DIR`) | [Antigravity](docs/providers.md#antigravity) |
| `grok.js` | `'grok'` | `grok-` | `~/.grok/sessions/<url-encoded-cwd>/<id>/`, optional `active_sessions.json` | [Grok](docs/providers.md#grok) |
| `kimi.js` | `'kimi'` | `kimi-` | Kimi Code `~/.kimi-code/` | [Kimi](docs/providers.md#kimi) |
| `opencode.js` | `'opencode'` | `opencode-` | Read-only `~/.local/share/opencode/opencode.db` (`node:sqlite`) | [OpenCode](docs/providers.md#opencode) |
| `omp.js` | `'omp'` | `omp-` | `~/.omp/agent/sessions/` parent & nested-agent JSONL | [OMP](docs/providers.md#omp) |
| `deepseek.js` | `'deepseek'` | `deepseek-` | `~/.local/state/deepseek-cc-mcp/` (`DEEPSEEK_CC_STATE_DIR` / `CLAUDEVILLE_DEEPSEEK_STATE_DIR`) | [DeepSeek MCP](docs/providers.md#deepseek-mcp) |
| `glm.js` | `'zai'` | `zai-` | `~/.local/state/glm-cc-mcp/`, standalone ACP JSON, T3/Hobotnica ACP GLM | [GLM MCP/ACP](docs/providers.md#glm-mcp-and-acp) |

Shared adapter modules (`claudeville/adapters/`):

- `turnState.js` — provider-neutral `working` / `tool_pending` / `awaiting_input` / `unknown` derivation and pending-tool classification.
- `gitEvents.js` — best-effort commit/push/forge extraction and repository-only `provider: 'git'` synthesis.
- `dialogue.js` — provenance-tagged `dialogue` (model-written text, trimming/redaction disclosed) and detail `finalMessage`.
- `toolResults.js` — bounded provider-reported `lastResults`.
- `hooks.js` — transient in-memory overlay fed by `POST /api/ingest/hook` (never writes to disk or replaces discovery).
- `hobotnicaPush.js` — instance-scoped in-memory fold fed by `POST /api/ingest/hobotnica` (`hobotnica-telemetry.v1`): overlays disk sessions by canonical ID, synthesizes diskless GLM (`zai-hbt-<id>`) and DeepSeek (`deepseek-hbt-<id>`) rows/details, resolves wave `parentSessionId`/`rootSessionId`, handles `supersedes`, sanitizes `teamName` (≤ 64 chars), `lastTurnActivityAtMs`, `mood`, `chiefOfStaffScope`, and expires pushed state at 30 s stale / 60 s drop. [Local API](../../docs/local-api.md)
- `sessionPresentation.js` — server-side model identity, display label, sprite id, token normalization, and cost estimate.
- `shared.js` — bounded non-blocking (`O_NONBLOCK`) JSONL tail readers, parse diagnostics, read-failure tracking, `stripShellLocationPrefix`, and `mcpJobOwnerAlive` (PID + `/proc` start ticks).
- `t3code.js` — read-only `node:sqlite` queries against T3 Code (`~/.t3/userdata/statev2.sqlite`) and Hobotnica (`$HOBOTNICA_HOME/userdata/statev2.sqlite`) shared by `antigravity.js`, `claude.js`, `codex.js`, `glm.js`, and `grok.js`.

Implementation helpers (`claudeville/adapters/lib/`):

| Helper | Responsibility |
| --- | --- |
| [`codexDiscovery.js`](lib/codexDiscovery.js) | Codex rollout day-directory warm/reconcile discovery store and MCP thread linking |
| [`codexRollout.js`](lib/codexRollout.js) | Pure Codex rollout parsing, metadata/tail projection, turn-state folding, and git-event helpers |
| [`codexUsage.js`](lib/codexUsage.js) | Pure Codex token usage folding, model cost calculation, and rate-limit / credit balance helpers |
| [`gitRepoIdentity.js`](lib/gitRepoIdentity.js) | Filesystem-only `repoRoot`/checkout/worktree resolution (no subprocesses), cached by `.git` stamp |
| [`gitShellParser.js`](lib/gitShellParser.js) | Shell script & argv command parser for git and `gh` forge/check events |
| [`gitWireCodec.js`](lib/gitWireCodec.js) | Git event normalization, scrubbing, dedupe, hashing, and compact positional wire codec |
| [`gitWorker.js`](lib/gitWorker.js) / [`gitWorkerState.js`](lib/gitWorkerState.js) | Queued, bounded git enrichment subprocesses, repo probes, and shared counters |
| [`glmProjection.js`](lib/glmProjection.js) | Standalone ACP GLM snapshot projection (tool timing, turn state, context window) sharing `glmTranscript.js` |
| [`glmTranscript.js`](lib/glmTranscript.js) | Standalone ACP GLM and T3 GLM transcript & todo accumulation |
| [`hookRedaction.js`](lib/hookRedaction.js) | Zero-dep credential redaction shared by server overlay and shell hook client |
| [`mcpJournal.js`](lib/mcpJournal.js) | Bounded journal tail + guarded append cursors for GLM, DeepSeek, and Codex MCP |
| [`resumeCommand.js`](lib/resumeCommand.js) | Shell-safe CLI resume commands |
| [`t3GlmProjection.js`](lib/t3GlmProjection.js) | T3 Code (`default_provider`) and Hobotnica (`provider_instance_id`) ACP GLM projection (`UNRECOGNIZED_SCHEMA` if neither exists) |
| [`t3Lineage.js`](lib/t3Lineage.js) | T3/Hobotnica thread lineage, active delegates/runs, root thread state (settled, `chiefOfStaffScope`), and `titleRenamed` titles |
| [`t3StateDb.js`](lib/t3StateDb.js) | Shared read-only `node:sqlite` connection, prepared statements, query cache, and watermarks |

## Adapter registry behavior

Registration and runtime metadata (`provider`, `name`, `supportsDetail`, `supportsWatchPaths`) live in `claudeville/adapters/index.js` — do not add a second provider allowlist in `server.js`:

```js
const adapters = [
  new ClaudeAdapter(), new CodexAdapter(), new GeminiAdapter(), new GrokAdapter(),
  new KimiAdapter(), new OpenCodeAdapter(), new OmpAdapter(), new DeepSeekAdapter(),
  new GlmAdapter(), new AntigravityAdapter(),
];
```

- `getAllSessions(activeThresholdMs)` checks `isAvailable()` on scanned providers, skips unavailable ones, isolates per-adapter failures, merges results sorted by `lastActivity` descending, and caches lists (2,000 ms base; clean providers use an adaptive scan TTL of `clamp(sweepMs * 15, 2000, 30000)` ms while degraded/unavailable providers retry at the 2,000 ms base TTL).
- `getAllSessions(activeThresholdMs, { overlayOnly: true })` refolds hooks into the cached normalized, Git-enriched baseline even past TTL expiry, preserving cache timestamp and provider freshness (force, missing baseline, or dirty provider triggers normal collection).
- `getCachedSessionsWithOverlays(activeThresholdMs)` refolds the last normalized observations for the active window without consuming dirtiness, renewing TTL, restamping freshness, or reading transcripts.
- `getSessionDetailByProvider(provider, sessionId, project)` and `getSessionDetailsBatch(items)` dispatch by provider, cache details for 5,000 ms, and fall back to stale cached detail (up to 60 s) on adapter error.
- `getAllWatchPaths({ sessions, activeThresholdMs })` tags each returned path with its `provider` and records failures in provider health.
- `getActiveProviders()` feeds `/api/providers`.
- `normalizeSession(session)` and `normalizeDetail(detail, context)` are the final API-shape gate supplying safe defaults for nullable fields.

<a id="jsonl-parse-diagnostics"></a>
### JSONL parse diagnostics and warm-read caches

`shared.js` (`parseJsonLines` / `readJsonLines`) tracks `parsedLines`, `skippedLines` (malformed mid-window lines), and `trailingPartials` (benign partial last line), exposed at `/api/perf` under `jsonlDiagnostics` (`CLAUDEVILLE_DEBUG_JSONL=1` logs every skip). Parsed tails share byte-bounded state (SV-1: records only, running byte estimates; `tailCache.parsed` on `/api/perf`):

- Shared tail state: **128 MiB** (`CLAUDEVILLE_TAIL_STATE_CACHE_MAX_BYTES`); 30 s reconciliation prunes quiet ended sessions past active window + 10 min (SV-2).
- Claude parsed-tail entries: **32 MiB** (`CLAUDEVILLE_CLAUDE_PARSED_TAIL_CACHE_MAX_BYTES`).
- Claude transcript aggregates: **128 MiB** (`CLAUDEVILLE_CLAUDE_TRANSCRIPT_CACHE_MAX_BYTES`, 2× active-working-set overrun up to **256 MiB**).
- Warm-read paths: Claude folds only appended bytes when `dev`/`ino` and tail guard match (memoizing per-file derived fields and per-call tool/git results, SV-2b); `lib/mcpJournal.js` keeps guarded byte-offset append cursors for DeepSeek, GLM, and Codex; `lib/t3StateDb.js` and OpenCode keep persistent read-only SQLite connections and change watermarks; `kimi.js` caches a signature-keyed, tail-bounded read of `session_index.jsonl` (`KIMI_CODE_INDEX_MAX_LINES = 4096` lines, 8 MiB tail cap).

### Checking adapters against live logs

`npm run truth:check` (`scripts/adapters/truth-check.mjs`, `-- --hours=24`) independently parses recent Claude, Codex, and T3/Hobotnica GLM logs (read-only, local, not in CI) and compares tokens, cost, final turn state, and parent links against adapter output. Prints counts, session-id prefixes, and field names only; exits 1 on disagreement or missing fields, 0 when a provider has no logs. Active files written in the last minute are skipped. Run after CLI updates.

### Runtime tuning and diagnostic overrides

Diagnosis/tuning knobs only (unset behavior is the tuned default; caps clamp to bounds):

| Variable | Default | Effect |
| --- | --- | --- |
| `CLAUDEVILLE_CODEX_ROLLOUT_FILE_CAP` | `100000` | Caps Codex rollout discovery sweep and cache size |
| `CLAUDEVILLE_CODEX_STATE_DIR` | `CODEX_CC_STATE_DIR`, else `~/.local/state/codex-cc-mcp` | codex-cc-mcp state directory (`journal.jsonl`) |
| `CLAUDEVILLE_DIALOGUE_SOURCES` | all kinds | Comma-separated allowlist (`intent`, `plan`, `thinking`, `assistant`); empty disables dialogue |
| `CLAUDEVILLE_GIT_WORKER_CONCURRENCY` | `2` (1–8) | Concurrent git enrichment subprocesses |
| `CLAUDEVILLE_GIT_WORKER_QUEUE_DEPTH` | `32` (1–256) | Queued git commands before shedding |
| `CLAUDEVILLE_GIT_WORKER_TIMEOUT_MS` | `750` (50–10000) | Single git subprocess timeout |
| `CLAUDEVILLE_GIT_WORKER_RETRY_BASE_MS` | `1000` (100–60000) | Base delay of doubling retry backoff |
| `CLAUDEVILLE_GIT_WORKER_RETRY_MAX_MS` | `30000` (base–300000) | Retry backoff cap |
| `CLAUDEVILLE_GLM_ACP_SESSION_DIR` | `~/.local/state/glm-acp-agent/sessions` | Standalone ACP GLM session JSON directory |
| `CLAUDEVILLE_OPENCODE_CONFIG_DIR` | `~/.config/opencode` | OpenCode config directory |
| `CLAUDEVILLE_OPENCODE_STATE_DIR` | `~/.local/share/opencode` | OpenCode state directory |
| `CLAUDEVILLE_OPENCODE_DB` | `<state dir>/opencode.db` | OpenCode SQLite database path |
| `CLAUDEVILLE_REPOSITORY_SCAN_MAX` | `80` (≥ 1) | Max projects discovered from repo scan root per refresh |
| `CLAUDEVILLE_REPOSITORY_SCAN_ROOT` | `~/Documents/git` | Root directory for cold GitHub-remote repo fallback |
| `CLAUDEVILLE_REPOSITORY_UNPUSHED_EVENT_TTL_MS` | 7 days (≥ 1 h) | Unpushed-commit horizon for scanned branches and standalone Repo Watch |
| `CLAUDEVILLE_TRANSCRIPT_ASYNC_THRESHOLD_BYTES` | 8 MiB (≥ 64 KiB) | Claude transcript size above which scans run off the poll tick |
| `CLAUDEVILLE_WATCH_ZERO_CLIENT_GRACE_MS` | `15000` (≥ 50) | Dynamic watcher retention after the last WebSocket client leaves |

## Contract

Each adapter class exposes JS class getters (`name`, `provider`, `homeDir`) and methods:

| Member | Kind | Returns | Consumer |
| --- | --- | --- | --- |
| `name` | getter | Display string (e.g. `'Claude Code'`) | `getActiveProviders()`, `/api/providers` |
| `provider` | getter | Stable id (`claude` / `codex` / `gemini` / `antigravity` / `grok` / `kimi` / `opencode` / `omp` / `deepseek` / `zai`) | Registry dispatch and session objects |
| `homeDir` | getter | Absolute source directory path | `getActiveProviders()` |
| `isAvailable()` | method | `boolean` | Gates registry scans |
| `getActiveSessions(activeThresholdMs)` | method | `Session[]` | Polling tick and `/api/sessions` |
| `getSessionDetail(sessionId, project)` | method | `{ toolHistory, messages, tokenUsage?, finalMessage?, resumeCommand?, sessionId }` | `/api/session-detail` ([detail-only fields](#detail-only-fields)) |
| `getWatchPaths({ sessions, activeThresholdMs })` | method | `WatchPath[]` | `startFileWatcher()` |

`toolHistory` items are `{ tool, detail, ts }` plus optional `toolExitCode` (number: Codex, Kimi Code, OpenCode) and `toolStderr` (≤ 200 chars, non-zero exits or Kimi Code flagged failure).

### Claude-only optional methods

`ClaudeAdapter` also exposes `getTeams()` (`/api/teams`, `AgentManager._buildTeamMembers`) and `getTasks()` (`/api/tasks`).

## Normalized session object

Consumed by `AgentManager` (`src/application/AgentManager.js`) and gated by `normalizeSession`:

| Field | Type | Notes |
| --- | --- | --- |
| `sessionId` | string | Unique across providers (`codex-`/`gemini-`/`antigravity-`/`grok-`/`kimi-`/`opencode-`/`omp-`/`deepseek-`/`zai-` prefixes; Claude raw uuid; `subagent-<id>`; synthetic `git-repo-<hash>`). |
| `provider` | string | One of the 10 adapter ids or synthetic `'git'`. Antigravity and OMP also carry `underlyingProvider`; DeepSeek-backed OpenCode keeps `'opencode'` with `model: 'deepseek/...'`. |
| `agentId` | string \| null | Provider thread id; nullable for Gemini. |
| `agentType` | `'main' \| 'sub-agent' \| 'team-member' \| 'workflow-subagent' \| 'repository'` | Default `'main'`. Claude `Agent` launches always use `'sub-agent'` (kind in `subagentKind`). |
| `subagentKind` | string \| null | `'mcp'` (fleet threads), `'swarm'` (Antigravity swarm), `'delegate'` (T3/Hobotnica), Antigravity `TypeName`, or Claude `Agent` kind / meta `spawnedAgentType`. |
| `agentName` | string \| null | Provider human label (Codex `thread_name`/`agent_nickname`, Claude team/meta `name`/description, MCP job label, Antigravity `/rename` or child `Role`). |
| `userNamed` | boolean | `true` only when operator-renamed (Claude `nameSource: 'user'`, or T3/Hobotnica `titleRenamed: true`). Default `false`. |
| `agentPath` | string \| null | Codex-only spawned `agent_path` (last segment is chat alias). |
| `teamName` | string \| null | Explicit team membership (Claude `~/.claude/teams/` or meta `teamName`, or pushed `teamName`). Never path-inferred. |
| `agentColor` | string \| null | Claude-only teammate colour name mapped via `HARNESS_HUES` (FK-7). |
| `project` | string \| null | Absolute working directory (`null` if Gemini hash cannot reverse). |
| `model` | string | Latest real transcript model across virtual records/tail rollovers; defaults to `provider`. |
| `status` | `'active'` | Always `'active'` on wire; idle/terminated inferred client-side by `AgentManager`. |
| `lastActivity` | number (ms) | Latest of file mtime and in-file timestamp (sort key). |
| `lastTool` / `lastToolInput` | string \| null | Newest tool and ~60-char summary (shell commands drop leading `cd`/`git -C` via `stripShellLocationPrefix`; Claude keeps inner tool during REPL/Poll). |
| `lastMessage` / `lastPrompt` | string \| null | Latest assistant text / user prompt (≤ 200 chars). |
| `todos` | array | Up to 64 `{ subject, status, phase }` items (`pending`/`in_progress`/`completed`, subject ≤ 200, phase ≤ 80 or null). |
| `gitBranch` | string \| null | Provider-recorded branch (≤ 256 chars). |
| `repoRoot` / `worktree` | string / `{ name, path, isMain }` | Added by git enrichment when inside a repository; absent outside. |
| `tokenUsage` | object \| null | Normalized tokens (see [Token normalization](#token-normalization)). |
| `parentSessionId` | string \| null | Launching session id on subagents, MCP jobs, and delegates (nested Claude subagents name their real parent when its transcript is in the same `subagents/` dir). |
| `headless` | boolean | `true` for Codex `exec`/`mcp` runs (and children) and GLM MCP threads (`glm-cc-mcp`). |
| `rootSessionId` | string \| null | Claude-only (PV-15) main session at the top of a subagent's crew (`rootSessionId \|\| parentSessionId` for crew grouping); also resolved on Hobotnica waves. |
| `underlyingProvider` | string \| null | Hosted model provider for OMP (`'zai'`, etc.) and Antigravity (`'gemini'` default). |
| `reasoningEffort` | string \| null | `low`/`medium`/`high`/`xhigh`/`max` from newest real record (Claude, Codex, OMP, DeepSeek, GLM, Antigravity); null otherwise. |
| `workflowId` | string \| null | Workflow run id (`wf_<id>`) on Claude workflow sub-agents; null elsewhere (including Antigravity). |
| `workflowName` | string \| null | Human workflow name on Claude (from run-script filename) and Antigravity workflow runs (without `workflowId`); null otherwise. Never group on `workflowName` alone. |
| `workflowPhase` | string \| null | Claude workflow helper phase (≤ 80 chars); null elsewhere. |
| `crewProgress` | object \| null | `{ started, done, failed, phase, source }` (`'workflow'` from Claude `journal.jsonl`, or `'hobotnica'` from `statev2.sqlite` active delegate batch). |
| `crewCost` | object \| null | Claude-only `{ usd, agents, availability }` subagent cost total. Never add to `cost.usd` when `cost.includesSubagents` is set or `cost.availability === 'partial'`. |
| `compactions` | array \| null | Claude-only (Spec 04 §3.2). Oldest-first last 4 validated `system`/`compact_boundary` records: `{ at, trigger, preTokens, postTokens, durationMs }` (`trigger`: `'manual' \| 'auto' \| 'unknown'`; extra metadata redacted). `[]` = scanned with zero boundaries; `null` on non-Claude or unscanned sessions. |
| `compactionCount` | number \| null | Claude-only integer count of valid, deduplicated `compact_boundary` records in scanned window (`0` when `compactions` is `[]`; `null` when `compactions` is `null`). |
| `permissionMode` | string \| null | Claude-only (`'default'` / `'plan'` / `'acceptEdits'` / `'bypassPermissions'`). |
| `turnState` | string | `'working'`, `'tool_pending'`, `'awaiting_input'`, or `'unknown'` via `turnState.js` (`adapter-conformance.test.mjs` tables per-provider coverage). |
| `backgroundPending` | object \| null | Claude & Antigravity (PV-2) `{ count, kinds, since }` of unfinished background launches (`agent`/`workflow`/`teammate`/`bash`/`monitor`); keeps lead in WORKING-family "Waiting on crew". |
| `script` | object \| null | Claude active `REPL`/`Poll` wrapper `{ tool, description, since }` (description ≤ 120 chars). |
| `pendingTool` / `pendingSince` | string / number \| null | Unanswered tool call name and issue timestamp (ms); elapsed time never proves an approval prompt. |
| `apiError` | object \| null | Trailing API/turn error `{ kind, status, at }` (Claude `isApiErrorMessage`, Codex `task_complete.error`, Antigravity `ERROR_MESSAGE`, OMP `stopReason: 'error'`, OpenCode `error`, Grok `turn_ended` error, MCP `failed`/`timeout`/`crashed`). |
| `waitReason` | string \| null | `'question'`, `'approval'`, or `'plan_review'`. Registry clears `'question'`/`'plan_review'` (plus `openQuestion`/`awaitingSince`) on `parentSessionId` or `headless` sessions; `'approval'` stays. |
| `openQuestion` | object \| null | Codex-only (PV-6) `{ since, count }` for unanswered `request_user_input_async` calls while `turnState` stays `'working'`. |
| `awaitingSince` / `turnStartedAt` | number \| null | Wait/closure timestamp and current-turn start timestamp (ms). |
| `sessionEndedAt` | number \| null | Explicit exit ms (OMP `session_exit`, Antigravity `/exit`/`/quit`, Claude Linux process exit or `SessionEnd` hook); triggers immediate gate departure. |
| `lastTurnDurationMs` | number \| null | Last completed turn duration (Claude `turn_duration`, Codex `task_complete`, DeepSeek/GLM `duration_s`); clears when a new turn starts. |
| `settledAt` / `resident` | number \| null / boolean | Added by `sessionResidency.js` (`settledAt` clears "your move"; `resident: true` marks retained observation after provider stops reporting). |
| `dialogue` | object \| null | `{ text, full, kind, source, authorship, fidelity, redacted, observedAt, actionId }` (`kind`: `intent`/`plan`/`thinking`/`assistant`; text ≤ 80, full ≤ 400; drops lines > 90 s old). |
| `workingSet` | array | Up to 16 `{ path, op, at, source }` file observations (`read`/`write`; `transcript`/`hook`/`push`), newest first. |
| `waveId` / `supersedes` / `hobotnica` | string / object \| null | Hobotnica wave id (≤ 128), replaced canonical `sessionId`, and thread focus identity `{ instanceId, threadId, childThreadId, subagentId, parentThreadId, waveId }`. |
| `chiefOfStaffScope` | string \| null | `"project"` or `"global"` when the session's Hobotnica thread is a Chief of Staff. A live push wins; otherwise `adapters/index.js` reads it from `statev2.sqlite`. Repeated in `hobotnica.chiefOfStaffScope` when set. |
| `taskProgress` / `tasks` | object \| null / array | Claude-only `{ done, total, source }` (`'exact'` or `'inferred'`) and up to 12 `{ subject, status }` items. |
| `sendMessages` | array | Claude & Antigravity up to 10 `{ recipient, messageType, summary, ts }` edges (summary ≤ 80 chars). |
| `gitEvents` | array | Backend-extracted git/forge/checks events (dry-runs omitted; see [Git event extraction](#git-event-extraction)). |
| `lastResults` | array | Up to 5 newest `{ id, tool, detail, exitCode, exitCodeSource, durationMs, completedAt, source, location, noOutput }` (see [Command results](#command-results)). |

### Detail-only fields

`getSessionDetail` adds two fields absent from `/api/sessions` (both `null` when unavailable):

- `finalMessage`: `{ text, truncated }` — last assistant message of the last closed turn (Markdown/newlines preserved, redacted via `dialogue.js`, capped at 12,000 chars). Survives a newer running turn; `null` if `CLAUDEVILLE_DIALOGUE_SOURCES` excludes `assistant`. Populated by Claude, Codex, Antigravity, Grok, DeepSeek, and GLM MCP.
- `resumeCommand`: shell-safe reopen command (`lib/resumeCommand.js`, e.g. `cd '/repo' && claude --resume <id>`). Populated by Claude, Codex, Antigravity, Grok, OpenCode, and OMP; `null` for subagents, headless runs, and T3/Hobotnica delegates.

### Command results

`lastResults` records only provider-reported call outcomes (never synthesized from disappearing tools or roster exits), deduplicated by deterministic `id`, capped at `TOOL_RESULT_LIMIT` (5) newest first, and requiring `completedAt`.

- **Providers:** Codex (`CommandExecution`), Kimi Code (`tool.result` exit/error flag), OpenCode (`state.metadata.exit`), OMP (`toolResult` `isError`), Claude (paired `tool_result` with explicit `is_error`, excluding wrappers/async/interrupted). Gemini, Grok, and DeepSeek publish none.
- **`exitCodeSource`:** `'exit'` (recorded process exit code) vs `'flag'` (boolean error flag; `null` when `exitCode` is `null`). Consumers require `'exit'` for failures except OMP and flag-only Kimi Code (`OutcomeSignals.flagIsFailure`; Claude flags never count as command failure).
- **`location` & `noOutput`:** 8-hex location fingerprint (`cwd` + `cd`/`git -C` hops via `toolResultLocation`) prevents cross-directory Mended Mark pairing; `noOutput: true` marks silent exit-1 searches as non-failures.

### Observation and signal certainty

- **Hook keying:** Keyed by `(provider, sourceId)` matching `sourceSessionId`, `agentId`, and unprefixed `sessionId`; identical raw IDs across providers never collide.
- **Freshness (SV-5):** `freshness: { state, observedAt, ageMs }`. Unchanged observations reuse the prior freshness object so unchanged villagers stay quiet on the wire. Failed scans/details retain the last good slice as `'stale'` for at most 60 s, then `'unavailable'`.
- **Certainty & expiry:** `signalCertainty` is `'observed'`, `'inferred'`, or `'unavailable'`, with `signalObservedAt` and `signalStale`. Pending ordinary tools stay work indefinitely. Unanswered approval hooks and `SessionEnd` hooks hold up to 30 min (until resolved by a hook or newer turn); other hook overlays stop merging at 10 s and expire at 30 s. Claude `SubagentStop` arrives under the lead's id and never closes the lead's turn.
- **Rate limits:** Claude quota utilization is pressure, not enforcement. Session `rateLimit: { enforced: true }` requires an observed rejection (e.g. `stop_reason: 'rate_limited'`); account-wide enforcement requires matching provider and explicit account ID. Account LIMIT stays on account surfaces only.

### Git event extraction

`gitEvents.js` extracts high-signal repository events from raw tool commands:

- **Included:** `git commit`, `git push`, `git pull`, `git fetch`, `gh pr|issue|release create`, `gh pr merge`, `gh release edit` (publishing a prior draft via `--draft=false`), `gh pr checks`, and `gh run watch`. Dry-runs, `--help`, `--short`/`--porcelain`/`--long`, and `gh pr merge --disable-auto` are omitted. Arming commands (`gh pr merge --auto`, `gh release create --draft`) report no outcome unless stdout reports completion.
- **Shell & argv parsing (`lib/gitShellParser.js`):** Handles `&&`/`||`/`;`/`|` chains, subshells, `bash -c`/`sh -lc`, wrapper prefixes (`env`/`time`/`timeout`/`command`/`nice`/`sudo`), redirections, heredocs (data only), and argv arrays. Tracks `cwd` (after `cd`, `git -C`, `workdir`, or transcript `cwd`) and resolves `repoRoot`, `checkout`, and `worktree: { name, path, isMain }` from the filesystem (`resolveRepoIdentity`, no subprocesses). Commands with unresolvable directories yield `unresolved: true` and are dropped during enrichment.
- **Outcomes & freezing:** Exit status belongs to the last segment, while segment output (`[branch sha]`, `! [rejected]`) always wins (`|| true` cannot launder a rejected push). `stderr` caps at 2 KB. Commits emit only when created (`sha`, `branch`/`detached`, `label`, `attribution: 'observed'`); pushes carry `refs`, `status`, `reason`, `tagsOnly`/`tag`, `deleted`. Branch/worktree/tag state freezes by event id on first observation. Completion outcomes come from Claude, Codex, OpenCode, and Kimi Code; Gemini, Grok, Kimi v1, and OMP carry `confidence: 0.85` with no `success`. `checks` events cap at 8 per project.
- **Repository enrichment (`lib/gitWorker.js`):** Scans each `repoRoot` once: one `for-each-ref` + one `git log --source <branches> --not --remotes` (at most 24 branches; extra unpushed branches count in `/api/perf` `truncatedBranches`), skipped when no ref signature moved (zero subprocesses on warm polls). Detects squash merges (`diff --raw` + `log --first-parent --raw`) and rebase/cherry-pick landings (`rev-list --cherry-mark`) against the default branch once per `(branch tip, default tip)`. Departed unpushed commits become `synthetic: 'transition'` pushes (with `landedShas`) if a remote-tracking ref contains or landed them, else `type: 'rewritten'` (`oldShas`, `replacements`; resets are never pushes). First scan after boot replays recent `update by push` reflog departures. Linked worktrees watch both their own git dir and shared refs in commondir. Set `CLAUDEVILLE_DISABLE_GIT_ENRICHMENT=1` to disable enrichment for diagnosis; `/api/perf` exposes `gitEnrichment`.

### Token normalization

Readers accept `tokenUsage` (canonical), `tokens`, or raw `usage`, normalizing aliases:

- `input`: `input_tokens` / `inputTokens` / `prompt_tokens` / `promptTokens` / `total_input_tokens`
- `output`: `output_tokens` / `outputTokens` / `completion_tokens` / `completionTokens` / `total_output_tokens`
- `cacheRead`: `cached_input_tokens` / `cache_read_input_tokens` / `cacheReadInputTokens`
- `cacheCreate`: `cache_creation_input_tokens` / `cacheCreationInputTokens` (`cacheCreate1h` priced at 2× input rate on Claude)
- `reasoningTokens`: `reasoning` / `reasoning_tokens` / `reasoning_output_tokens` / `reasoningOutputTokens` / `tokens_reasoning`

`reasoningInOutput` disambiguates billing: OpenCode stores reasoning separately (`false`, billed at output rate); Codex includes it in `output_tokens` (`true`, not double-billed).

Normalized usage and cost carry `availability: 'observed' | 'partial' | 'unavailable'`. Numeric DTO slots may stay `0` for arithmetic, so consumers check `availability`; unavailable estimated cost is `usd: null` / `estimatedCost: null`, while observed zero stays `0`. Grok context occupancy sets `availability: 'unavailable'`. Provider-reported cost stays observed even if token coverage is unavailable.

### Model identity and pricing

Adapters resolve model strings via `../src/config/models.json` and generated `models.generated.js` (`require(esm)` — never hand-edit). Effort/accessory policy stays in `../src/presentation/shared/ModelVisualIdentity.js` keyed by `modelClass`. Probe changes with `npm run models:resolve -- <provider> <model>`.

## `getWatchPaths()` shape

`getWatchPaths({ sessions, activeThresholdMs })` returns descriptors merged per `type:path` in `canonicalizeWatchDescriptors()`:

```js
{
  type: 'file' | 'directory',
  path: string,
  filter?: string, filters?: string[],                   // directory filename suffix filters
  scope?: 'active' | 'recent' | 'discovery' | 'static',  // default 'discovery'
  kind?: string, sessionId?: string, project?: string,   // dirty-cache invalidation scope
  probe?: boolean,                                       // stat-probe on 2 s scheduler tick
  dynamic?: boolean,                                     // default true for active/recent
  priority?: number, activity?: number,                  // ordering under dynamic cap
}
```

- Shallow `fs.watch` only (`recursive` ignored). Return exact active files and parent directories.
- Stable (`discovery`/`static`) paths stay watched; dynamic (`active`/`recent`) paths run only while WebSocket clients exist, retire after 15 s (`CLAUDEVILLE_WATCH_ZERO_CLIENT_GRACE_MS`), and cap at 512 (`CLAUDEVILLE_WATCH_DYNAMIC_CAP`).
- `probe: true` paths cap at 1,024 (`CLAUDEVILLE_WATCH_PROBE_CAP`). Missing paths retry with 200 ms–5 s backoff (8 attempts); watcher errors fall back to bounded signature scans. Relevant events debounce broadcasts at 100 ms; the 2 s scheduler also runs git-state scans and 30 s topology reconciliation.

## How to add a provider

1. Create `claudeville/adapters/<name>.js` implementing the contract above (place internal helpers in `claudeville/adapters/lib/`).
2. Register the instance and metadata in `claudeville/adapters/index.js`.
3. Ensure `isAvailable()` returns `false` (never throws) when the provider store is absent, and `getWatchPaths()` returns shallow descriptors.
4. Add redacted synthetic fixtures under `scripts/adapters/fixtures/<name>/` and follow Track A in [`docs/agent-provider-addition.md`](../../docs/agent-provider-addition.md).
5. Validate with `node --check claudeville/adapters/<name>.js`, `npm run check:adapter-fixtures`, `npm run verify:server`, and `/api/providers` + `/api/sessions` on the running server.

## Fixture catalog

Redacted synthetic fixtures live under `scripts/adapters/fixtures/` (verified by `npm run check:adapter-fixtures`):

| Provider | Fixture path | Detailed notes & mini-fixtures |
| --- | --- | --- |
| Claude | `scripts/adapters/fixtures/claude/` | [`docs/providers.md#claude`](docs/providers.md#claude) |
| Codex | `scripts/adapters/fixtures/codex/` | [`docs/providers.md#codex`](docs/providers.md#codex) |
| Gemini | `scripts/adapters/fixtures/gemini/` (synthetic via `gemini-adapter.test.mjs`) | [`docs/providers.md#gemini`](docs/providers.md#gemini) |
| Antigravity | `scripts/adapters/fixtures/antigravity/` | [`docs/providers.md#antigravity`](docs/providers.md#antigravity) |
| Kimi | `scripts/adapters/fixtures/kimi/` | [`docs/providers.md#kimi`](docs/providers.md#kimi) |
| OMP | `scripts/adapters/fixtures/omp/` | [`docs/providers.md#omp`](docs/providers.md#omp) |
| Grok | `scripts/adapters/fixtures/grok/` | [`docs/providers.md#grok`](docs/providers.md#grok) |
| OpenCode | `scripts/adapters/fixtures/opencode/` | [`docs/providers.md#opencode`](docs/providers.md#opencode) |
| DeepSeek MCP | `scripts/adapters/fixtures/deepseek/` | [`docs/providers.md#deepseek-mcp`](docs/providers.md#deepseek-mcp) |
| GLM MCP/ACP | `scripts/adapters/fixtures/glm/` | [`docs/providers.md#glm-mcp-and-acp`](docs/providers.md#glm-mcp-and-acp) |
