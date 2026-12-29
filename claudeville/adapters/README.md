# Provider Adapters

Read-only readers that pull active session data from local CLI provider stores (`~/.claude/`, `~/.codex/`, `~/.gemini/`, `~/.gemini/antigravity-cli/` (and T3 Code's `~/.t3/userdata/providers/antigravity/<instance>/antigravity-acp/`), `~/.grok/`, `~/.kimi/` and `~/.kimi-code/`, `~/.local/share/opencode/`, `~/.omp/`, and the state directories of the deepseek-cc-mcp and glm-cc-mcp MCP servers, `~/.local/state/deepseek-cc-mcp/` and `~/.local/state/glm-cc-mcp/`) and normalize it into a single shape the rest of ClaudeVille consumes.

## Purpose

Each adapter wraps one provider's on-disk session format and exposes a small uniform contract. The server (`claudeville/server.js`) and the application layer never touch provider files directly; they go through `adapters/index.js`, which iterates available adapters and aggregates results.

Adapters never write. Provider session files are inputs; do not mutate them.

## Provider sources

- `claude.js`: `~/.claude/` history, projects, session registry, teams, tasks, subagents, and workflow subagents.
- `codex.js`: recent `~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl` transcripts, `session_index.jsonl` names, and the optional codex-cc-mcp journal.
- `gemini.js`: `~/.gemini/tmp/<project_hash>/chats/session-*.jsonl` (record log, current CLI) and `session-*.json` (older CLIs), with best-effort project-hash reversal. A pending `ask_user` or `exit_plan_mode` call waits on the operator, and a batch of calls that were all cancelled closes the turn. The CLI records no approval prompt, no API error and no end marker after a plain reply, so those stay unreported.
- `antigravity.js`: `~/.gemini/antigravity-cli/` (plus best-effort discovery of `~/.gemini/antigravity/`, `~/.gemini/antigravity-ide/`, each T3 Code instance's `~/.t3/userdata/providers/antigravity/<instance>/antigravity-acp/`, and each Hobotnica instance's `$HOBOTNICA_HOME/userdata/providers/antigravity/<instance>/antigravity-acp/` and `$HOBOTNICA_HOME/providers/antigravity/<instance>/antigravity-acp/` — defaulting `$HOBOTNICA_HOME` to `~/.local/share/hobotnica`, querying `$HOBOTNICA_HOME/userdata/statev2.sqlite` for Hobotnica roots without querying stock `~/.t3/userdata/statev2.sqlite`; or only `CLAUDEVILLE_ANTIGRAVITY_DIR`) `brain/<conversation-id>/.system_generated/logs/transcript.jsonl` step transcripts, `history.jsonl`, `annotations/<conversation-id>.pbtxt` (explicit `/rename` titles only), `cache/last_conversations.json`, `cache/conversation_metadata.json`, and `settings.json`. Extracts model and reasoning effort (`gemini-4-carbon-high`, `Gemini 4 Carbon (High)`, `gemini-pro-orchestrator-neon`, etc.), uncached input + cache-read + output tokens, `workingSet`, `lastResults`, `gitEvents`, `toolSummary` intent dialogue, `ask_question` waits, `ERROR_MESSAGE` `apiError`, `/exit` `sessionEndedAt` (`/clear` keeps the conversation and is no end), presence liveness (a conversation whose `presence/<conversation-id>.lock` a live agy process holds, per Linux `/proc/locks`, stays active past the activity window for as long as it is held, idle at the prompt included; a swarm or subagent member of a held lead, which holds no lock of its own, stays while its own turn is open or while a background `run_command` task it started has not reported its end, for at most 60 minutes), and `invoke_subagent` / `run_workflow` / `swarm` `add` lineage (swarm workers carry `subagentKind: 'swarm'` and their member name). A conversation T3 Code or Hobotnica started as a delegate (`delegate_task`) takes its parent from its harness's state database (`~/.t3/userdata/statev2.sqlite` or `$HOBOTNICA_HOME/userdata/statev2.sqlite`), opened read-only through `node:sqlite` (no lineage without it): the run attempt whose `nativeThreadId` is the conversation names its thread, that thread's `lineage.parentThreadId` names the thread that started it, and the parent thread's latest attempt names the parent's own session. A Claude parent gives `parentSessionId` its Claude session id and an Antigravity parent its `antigravity-` id; a delegate of another provider stays on its own. Delegates carry `agentType: 'sub-agent'`, `subagentKind: 'delegate'`, and the task title as `agentName` unless renamed. A found link is kept, since a delegate's parent never changes. A T3 Code or Hobotnica thread the operator renamed (its payload's `titleRenamed: true`, re-read on every scan) carries its current title as `agentName` and `userNamed: true`, delegate or not; auto-generated titles stay unnamed. Conversations `conversation_metadata.json` marks `is_internal` are spawned agents and stay visible. In Orchestrator mode the session keeps its planner model (`gemini-pro-orchestrator-<planner>`) while executor steps report `gemini-flash-worker-agy`.
- `grok.js`: `~/.grok/sessions/<url-encoded-cwd>/<session-id>/` summaries, updates, and chat history; `active_sessions.json` is optional.
- `kimi.js`: legacy `~/.kimi/` wire/state data and Kimi Code indexes, transcripts, state, and config under `~/.kimi-code/`.
- `opencode.js`: read-only `~/.local/share/opencode/opencode.db`, including parent links and shell-derived git events.
- `omp.js`: `~/.omp/agent/sessions/` parent and nested-agent JSONL transcripts. `workingSet` uses observed `read`/`write` tool-call `arguments.path` and successful `edit` tool-result `details.perFileResults[].path` (not patch or result prose). Read selectors are removed; URI/device/archive targets and directories are excluded. Like Claude, it retains the latest 64 path observations and returns at most 16 distinct canonical paths, newest first, with `{ path, op, at, source: 'transcript' }`; the latest observation wins for repeated paths. Relative paths resolve against the recorded session cwd; paths inside the project are project-relative and other home paths use `~/`. Calls describe observed access intent, not proof of successful file I/O. The redacted local-store shape fixture is `scripts/adapters/fixtures/omp/working-set.jsonl`.
- `deepseek.js`: the deepseek-cc-mcp MCP server's state directory, `~/.local/state/deepseek-cc-mcp/` (`DEEPSEEK_CC_STATE_DIR`, or `CLAUDEVILLE_DEEPSEEK_STATE_DIR` to point ClaudeVille elsewhere). That server runs DeepSeek agents inside its own process, so no CLI session store records them. The adapter folds `journal.jsonl` (the last ~4000 jobs) into threads; one thread is one villager (`deepseek-<thread_id>`), and a `continue` job is the same villager's next turn. The latest job's `jobs/<job_id>/transcript.jsonl` supplies tools, tokens, and the call in flight: a turn's calls run in order and each is logged when it ends, so the first unlogged call of the last model record is `tool_pending`. A `finished` record closes the turn (`failed`, `timeout`, and `crashed` set `apiError`); an unfinished job whose server is gone (pid plus `/proc` start time, the server's own liveness rule) is `unknown`, and a live one stays listed however long it is silent. Speech is the last assistant message's `reasoning_content` (thinking) or `content`, read from the tail of `threads/<thread_id>.json` without parsing the whole file; a thread file larger than 64 MiB is never opened (a real thread is megabytes at most). That thread JSON alone goes through the descriptor-validating open (`O_NONBLOCK` + `O_NOFOLLOW` where supported, so no link is followed, and the opened descriptor re-validated as the very file `lstat` checked, same dev/ino); when it is rejected only that thread-tail speech is absent, and transcript-derived session data (tools, tokens, turn state) still comes from the job transcript. The journal also checks the resolved path and inode around a fold. Job transcripts and mission heads get a weaker gate: an `lstat` regular-file check on the pathname (never a symlink or a pipe) before the shared non-blocking bounded readers, so a swap after that check is not prevented — accepted because deepseek-cc-mcp's agents run sandboxed under bwrap with the state dir masked read-only and cannot write it. Cost is the server's own `cost_usd` (`cost.source: 'provider'`; it prices off-peak hours at half rate). No `gitEvents`, `lastResults`, or `workingSet`: the transcript keeps only a 200-character brief of each call and whether the tool threw.
- `glm.js`: the glm-cc-mcp MCP server's state directory, `~/.local/state/glm-cc-mcp/` (`GLM_CC_STATE_DIR`, or `CLAUDEVILLE_GLM_STATE_DIR` to point ClaudeVille elsewhere). That server runs each GLM agent as a headless Claude Code (`claude -p` against z.AI's Anthropic-compatible endpoint) whose `CLAUDE_CONFIG_DIR` is private to its thread, so its transcript never reaches `~/.claude/`. Sessions use the registry's existing `provider: 'zai'`, so the GLM identity, sprites, theme and Archive home apply unchanged. The adapter folds `journal.jsonl` (the last ~4000 jobs) into threads; one thread is one villager (`zai-<thread_id>`), and a `continue` job resumes the same Claude Code session. `threads/<thread_id>.json` names that session and its cwd, which place the transcript at `threads/<thread_id>/home/projects/<cwd slug>/<session>.jsonl`. Security model: everything outside a thread's `home/` is written by the glm-cc-mcp server and trusted; the thread home is the one directory a jailed agent may write, so nothing there is trusted to be what it claims. A transcript is read by its pathname through the shared Claude readers, but only as a validated target: the exact expected path under the resolved state root (any symlink anywhere on the path fails the check), a regular file per `lstat`, and every single read bracketed by a dev/ino check against the validated identity — a mismatch fails closed (the read's result is dropped and every Claude cache entry keyed by the path is purged, so a rejected read can never poison a later one, and a pending async scan for that path can no longer publish). The target is revalidated on every use, so a transcript created or replaced since the last scan is discovered or rejected on the next one, and a target that fails validation reads as no transcript at all. Known, accepted residual risk: an attacker who swaps the transcript aside and restores the real file inside the reader's own open wins that single race — the outside content reaches the village display, and until the transcript next changes it may keep being served from the shared cache it entered — display-only, local (the agent has no network and cannot read the browser), and it must beat both checks of one bracket; every read a bracket rejects is purged and never published. Thread metadata is read with `lstat` (links are never followed), regular files only, at most 64 KiB, and `O_NONBLOCK`, so an oversized or planted file can neither stall nor hang a scan. The transcript goes through the Claude adapter's own path-based readers (`claudeTranscript` in `claude.js`), so tools, dialogue, `lastResults`, `gitEvents`, `workingSet`, todos and tokens match Claude's. The journal decides the lifecycle: a `finished` or `cancelled` record closes the turn (`failed`, `timeout`, and `crashed` set `apiError`); an unended job whose server is gone (pid plus `/proc` start time, the server's own rule) is `unknown`; a live one takes Claude's transcript turn state, and `working` before Claude Code's first answer. The bounded tail (~4,000 jobs) is not the whole journal: each fold also consumes what was appended since the previous fold through a guarded byte-offset cursor (bounded per fold, so a burst drains over successive folds; rotation, truncation or a rewritten prefix invalidates every offset and recovers by re-consuming the journal from its start), so a terminal record reaches its retained job even when newer events roll the tail past it before the next scan; jobs are retained across folds while unfinished with a live server, or finished and still inside an active window, so a live villager never vanishes when newer events roll the tail past it, and a completed job past the window is rejected before its metadata or transcript is ever read. Sessions are `headless`. Cost is the registry estimate: the transcript's `cost-state` prices a model Claude Code does not know, so it is dropped.
- `turnState.js`: provider-neutral `working`, `tool_pending`, `awaiting_input`, and `unknown` derivation plus pending-tool classification.
- `gitEvents.js`: best-effort commit/push extraction and repository-only `provider: 'git'` synthesis.
- `dialogue.js`: provenance-tagged `dialogue` containing model-written text, with trimming and redaction disclosed, and the session detail's `finalMessage`.
- `toolResults.js`: bounded, provider-reported `lastResults` (see "Command results").
- `hooks.js`: the transient in-memory overlay fed by `POST /api/ingest/hook`; it never writes to disk and never replaces transcript discovery.
- `hobotnicaPush.js`: instance-scoped in-memory helper-plus-fold fed by `POST /api/ingest/hobotnica` (`hobotnica-telemetry.v1`). It overlays live telemetry onto disk sessions by canonical ID (holding pre-native disk-backed entries without phantom villagers), synthesizes diskless GLM (`zai-hbt-<id>`) and DeepSeek (`deepseek-hbt-<id>`) villagers and detail payloads, resolves cross-provider wave `parentSessionId` / `rootSessionId`, handles `supersedes` handoff, and expires pushed state after 30 s stale / 60 s drop TTL. Optional `teamName` is stripped of control and bidi characters and capped at 64 characters. Optional numeric `lastTurnActivityAtMs` supplies session activity independently of thread updates. Optional `mood` uses the portrait API allowlist. [Local API](../../docs/local-api.md)
- `sessionPresentation.js`: server-side model identity, display label, sprite id, token normalization, and cost estimate attached to every normalized session.
- `shared.js`: bounded JSONL tail readers, parse diagnostics, read-failure tracking, shared detail/summary helpers, the MCP job-owner liveness rule (`mcpJobOwnerAlive`) that `deepseek.js` and `glm.js` share, and non-blocking opens: every bounded reader opens its file read-only with `O_NONBLOCK`, and an `EAGAIN` read counts as zero bytes, so a stray pipe or socket planted in a state directory reads empty instead of hanging the scan.
- `t3code.js`: read-only `node:sqlite` queries against T3 Code (`~/.t3/userdata/statev2.sqlite`) and Hobotnica (`$HOBOTNICA_HOME/userdata/statev2.sqlite`, default `~/.local/share/hobotnica/userdata/statev2.sqlite`) state databases, shared by `antigravity.js`, `claude.js`, `codex.js`, `glm.js`, and `grok.js` (delegate lineage, renamed threads, active runs/delegates, and ACP GLM discovery).

Adapter implementation helpers live in `lib/`:

- [`gitRepoIdentity.js`](lib/gitRepoIdentity.js) resolves repository identity (`repoRoot`, checkout, worktree) from the filesystem without subprocesses and caches it by repository stamp.
- [`gitShellParser.js`](lib/gitShellParser.js) parses shell and argv tool commands into git and forge events.
- [`gitWireCodec.js`](lib/gitWireCodec.js) owns event normalization, scrubbing, dedupe, hashing, and compact JSON wire cloning.
- [`gitWorker.js`](lib/gitWorker.js) runs the queued, bounded git enrichment subprocesses and repository state probes.
- [`gitWorkerState.js`](lib/gitWorkerState.js) holds the shared git worker queue and counters.
- [`glmTranscript.js`](lib/glmTranscript.js) accumulates standalone ACP GLM and T3 GLM transcript output, including T3 todo projection.
- [`hookRedaction.js`](lib/hookRedaction.js) shares credential redaction between the server overlay and the lightweight shell hook client.
- [`mcpJournal.js`](lib/mcpJournal.js) folds bounded journal tails and guarded appends for GLM, DeepSeek, and Codex while retaining live jobs and recent completions.
- [`resumeCommand.js`](lib/resumeCommand.js) builds the shell command that reopens a session in its own CLI.
- [`t3GlmProjection.js`](lib/t3GlmProjection.js) projects T3 Code and Hobotnica ACP GLM runs into sessions and details. It reads both thread layouts: the `default_provider` and `active_provider_thread_id` columns (T3 Code), or `provider_instance_id` with `activeProviderThreadId` in the payload (Hobotnica). A database with neither provider column makes the provider `degraded` with `errorCode: 'UNRECOGNIZED_SCHEMA'`; one without any table yet is only empty.
- [`t3Lineage.js`](lib/t3Lineage.js) resolves T3 Code/Hobotnica thread lineage, active delegates and runs, and renamed titles.
- [`t3StateDb.js`](lib/t3StateDb.js) provides the shared read-only `node:sqlite` connection, prepared-statement pool, query cache, and change watermarks for T3 Code/Hobotnica and OpenCode.

Adapter availability is automatic; empty provider output is not necessarily an error. `adapters/index.js` caches lists for 2000 ms and details for 5000 ms. A detail failure returns stale cached data when available, otherwise an empty detail shape.

Registration and runtime metadata live in `claudeville/adapters/index.js`:

```js
const adapters = [
  new ClaudeAdapter(),
  new CodexAdapter(),
  new GeminiAdapter(),
  new GrokAdapter(),
  new KimiAdapter(),
  new OpenCodeAdapter(),
  new OmpAdapter(),
  new DeepSeekAdapter(),
  new GlmAdapter(),
  new AntigravityAdapter(),
];
```

`isAvailable()` is checked on every aggregation pass, so machines without a provider installed are silently skipped.
The registry also exposes provider metadata (`provider`, display `name`, `supportsDetail`, `supportsWatchPaths`) used by `server.js` for detail-route validation. Do not add a second provider allowlist in the server.

## Adapter registry behavior

`adapters/index.js` is the aggregation layer used by `server.js`; the server does not read provider files directly.

- `getAllSessions(activeThresholdMs)` skips unavailable adapters, isolates per-adapter failures, merges results, sorts by `lastActivity` descending, and caches the full list briefly.
- `getAllSessions(activeThresholdMs, { overlayOnly: true })` refolds hooks into the cached normalized, Git-enriched baseline even after list TTL expiry, preserving the original cache timestamp and provider freshness. Force, a missing baseline, or pending provider invalidation uses ordinary collection instead.
- `getCachedSessionsWithOverlays(activeThresholdMs)` refolds the last normalized observations for the matching active window, including while provider refreshes are pending. It returns `null` without matching observations and never consumes provider dirtiness, renews TTL, restamps freshness, or reads transcripts.
- `getSessionDetailByProvider(provider, sessionId, project)` dispatches to the matching adapter, caches successful detail payloads briefly, and returns stale cached details after an adapter error when possible. `getSessionDetailsBatch(items)` serves `POST /api/session-details` through the same path.
- `getAllWatchPaths({ sessions, activeThresholdMs })` passes each adapter its own current sessions, tags every returned path with the adapter's `provider`, and records watch failures in provider health instead of throwing.
- `getActiveProviders()` surfaces provider display names and home directories for `/api/providers`.
- `normalizeSession(session)` and `normalizeDetail(detail, context)` are the final API-shape gate. Adapters should still return the documented shape, but the registry supplies safe defaults for nullable fields before data reaches `server.js`.

The short caches are intentional. The browser, activity panel, dashboard mode, and WebSocket loop all poll near-live state, so the registry absorbs repeated identical reads without making the UI feel stale.

### JSONL parse diagnostics

The shared JSONL parser (`shared.js` `parseJsonLines` / `readJsonLines`) counts lines per adapter source: `parsedLines`, `skippedLines` (malformed lines mid-window — potential silent data loss), and `trailingPartials` (the benign partial final line of an actively-written file). Parsed tail records share the existing byte-bounded tail state, so unchanged polls reuse objects and safe appends parse only new lines. A parsed tail keeps only its records, never the raw line text, and its byte estimate is a running per-record sum, so an append reads, parses and estimates only its own bytes (SV-1). On top of that, Claude memoizes each transcript's derived session fields (summary inputs, turn state, permission mode, edges, tool results, git events and the projection) on the file's identity: an unchanged transcript costs a stat per field, and only clock-derived output (dialogue freshness) is recomputed. Tool results and git events are memoized per tool call as well; a memoized git event is re-parsed when its repository was unresolved or a repository scan froze new state for its id (SV-2b). Counts plus the most recent skip (file, byte offset relative to the read window, line size) are exposed via `/api/perf` as `jsonlDiagnostics`; parsed-tail hit/reuse counters are under `tailCache.parsed`. The shared tail state holds 128 MiB (`CLAUDEVILLE_TAIL_STATE_CACHE_MAX_BYTES`); the server's 30-second reconciliation additionally prunes entries whose file has been quiet past the active window plus a 10-minute grace, so ended sessions release their windows (SV-2), and Claude's parsed-tail entries hold 32 MiB (`CLAUDEVILLE_CLAUDE_PARSED_TAIL_CACHE_MAX_BYTES`) while its transcript aggregates hold 128 MiB (`CLAUDEVILLE_CLAUDE_TRANSCRIPT_CACHE_MAX_BYTES`, with a 2× active-working-set overrun up to 256 MiB). Each override is a byte count read at server start; `/api/perf` reports the shared limit as `tailCache.byteLimit`. Set `CLAUDEVILLE_DEBUG_JSONL=1` before starting the server to additionally log every skipped line with its offset and a snippet.

v0.78 adds three warm-read paths that skip re-reading unchanged provider data. Claude keeps a bounded in-memory transcript aggregate per file and folds only appended bytes when dev/ino and its tail guard still match (an unchanged transcript costs a stat and zero reads; rotation, truncation, or a guard mismatch discards the aggregate and scans from the start). The shared MCP journal reader (`lib/mcpJournal.js`) keeps guarded byte-offset append cursors for the DeepSeek, GLM, and Codex journals, invalidated by rotation, truncation, or a rewritten prefix. T3 Code/Hobotnica (`lib/t3StateDb.js`) and OpenCode keep persistent read-only SQLite connections, prepared-statement pools, and in-memory change watermarks (event sequences or rowid/count and per-session clock marks) so unchanged polls reuse cached rows instead of re-reading tables.

### Checking the adapters against the logs

`npm run truth:check` (`scripts/adapters/truth-check.mjs`, `-- --hours=24`) parses recent Claude and Codex transcripts and the T3 Code and Hobotnica GLM threads with a small parser of its own, and compares tokens, cost, final turn state and parent links with what the adapters report. It is local and read-only, and prints counts, session id prefixes and field names only. It exits 1 on a disagreement or on a field or column that is gone, and 0 with a note for a provider without logs. Files written in the last minute or during the run are counted, not compared. A turn that only the process registry, the MCP journal or a subagent's launcher ended is left out of the `turn` count. Unknown record types are listed without failing: add each to `KNOWN` once the adapter reads it or can ignore it. Run it after a CLI update; it is not part of CI.

### Runtime tuning and diagnostic overrides

The remaining runtime environment variables the server and adapters read. Each is a diagnosis or tuning knob, not a supported configuration surface; unset behaviour is the tuned default, and byte/number caps clamp to the bounds shown.

| Variable | Default | Effect |
| --- | --- | --- |
| `CLAUDEVILLE_CODEX_ROLLOUT_FILE_CAP` | `100000` | Stops a Codex rollout discovery sweep (and trims its discovery cache) after this many files |
| `CLAUDEVILLE_CODEX_STATE_DIR` | `CODEX_CC_STATE_DIR`, else `~/.local/state/codex-cc-mcp` | codex-cc-mcp MCP state directory (its `journal.jsonl`) |
| `CLAUDEVILLE_DIALOGUE_SOURCES` | all kinds | Comma-separated allowlist of dialogue kinds (`intent`, `plan`, `thinking`, `assistant`) extracted for the browser; an empty value disables dialogue entirely |
| `CLAUDEVILLE_GIT_WORKER_CONCURRENCY` | `2` (1–8) | Concurrent git subprocesses in the enrichment worker |
| `CLAUDEVILLE_GIT_WORKER_QUEUE_DEPTH` | `32` (1–256) | Queued git commands before new ones are shed |
| `CLAUDEVILLE_GIT_WORKER_TIMEOUT_MS` | `750` (50–10000) | Timeout of one git subprocess command |
| `CLAUDEVILLE_GIT_WORKER_RETRY_BASE_MS` | `1000` (100–60000) | Base delay of the doubling retry backoff |
| `CLAUDEVILLE_GIT_WORKER_RETRY_MAX_MS` | `30000` (base–300000) | Cap of the retry backoff |
| `CLAUDEVILLE_GLM_ACP_SESSION_DIR` | `~/.local/state/glm-acp-agent/sessions` | Directory of standalone ACP GLM session JSON files |
| `CLAUDEVILLE_KIMI_INDEX_FALLBACK_MAX_BYTES` | 2 MiB (≥ 64 KiB) | Byte budget of one Kimi Code index fallback rescan (sessions the loaded index does not cover) |
| `CLAUDEVILLE_KIMI_INDEX_FALLBACK_MAX_LINES` | `8192` | Line budget of the same rescan |
| `CLAUDEVILLE_KIMI_INDEX_FALLBACK_MAX_MS` | `20` | Time budget of the same rescan |
| `CLAUDEVILLE_OPENCODE_CONFIG_DIR` | `~/.config/opencode` | OpenCode config directory |
| `CLAUDEVILLE_OPENCODE_STATE_DIR` | `~/.local/share/opencode` | OpenCode state directory |
| `CLAUDEVILLE_OPENCODE_DB` | `<state dir>/opencode.db` | OpenCode SQLite database path |
| `CLAUDEVILLE_REPOSITORY_SCAN_MAX` | `80` (≥ 1) | Maximum projects discovered from the repository scan root per refresh |
| `CLAUDEVILLE_REPOSITORY_SCAN_ROOT` | `~/Documents/git` | Root directory scanned for Git repositories with a GitHub remote (cold repository fallback) |
| `CLAUDEVILLE_REPOSITORY_UNPUSHED_EVENT_TTL_MS` | 7 days (≥ 1 h) | Unpushed-commit horizon: branches with a commit inside the window are scanned (checked-out and session-observed branches are scanned whatever their age), and commit events older than the window drop out of standalone Repo Watch sessions |
| `CLAUDEVILLE_TRANSCRIPT_ASYNC_THRESHOLD_BYTES` | 8 MiB (≥ 64 KiB) | Claude transcript reads larger than this scan off the poll tick; the poll serves the cached aggregate until the scan lands |
| `CLAUDEVILLE_WATCH_ZERO_CLIENT_GRACE_MS` | `15000` (≥ 50) | How long dynamic watchers stay up after the last WebSocket client leaves |

## Contract

Each adapter class must expose the following getters and methods. Getters are JS class getters (no parentheses), not methods.

| Member | Kind | Returns | Consumer |
| --- | --- | --- | --- |
| `name` | getter | display string (e.g. `'Claude Code'`) | `getActiveProviders()`, surfaced via `/api/providers` |
| `provider` | getter | stable id (`'claude'` / `'codex'` / `'gemini'` / `'antigravity'` / `'grok'` / `'kimi'` / `'opencode'` / `'omp'` / `'deepseek'` / `'zai'`) | Adapter dispatch and adapter-backed session objects |
| `homeDir` | getter | absolute path to the provider's source dir | `getActiveProviders()` |
| `isAvailable()` | method | `boolean` | Gates every registry iteration |
| `getActiveSessions(activeThresholdMs)` | method | `Session[]` (see below) | Called from `server.js` per request and per polling tick |
| `getSessionDetail(sessionId, project)` | method | `{ toolHistory, messages, tokenUsage?, finalMessage?, resumeCommand?, sessionId }` | Served at `/api/session-detail`; see [detail-only fields](#detail-only-fields) |
| `getWatchPaths()` | method | `WatchPath[]` (see below) | Consumed by `server.js` in `startFileWatcher()` |

Registry metadata treats adapter-backed providers as detail-capable when `getSessionDetail` exists. Synthetic providers must be declared in the registry metadata instead of hard-coded in `server.js`.

`toolHistory` items are `{ tool, detail, ts }` plus two optional failure fields where the provider payload carries them: `toolExitCode` (number; Codex `exec_command_end` events matched by `call_id`, Kimi Code `tool.result.result` exit fields, OpenCode `state.metadata.exit`) and `toolStderr` (string, truncated to 200 chars, only set on non-zero exits and, for Kimi Code, on a flagged failure, which has no exit code). The Activity Panel renders non-zero `toolExitCode` as a warning chip on the tool row.

### Claude-only optional methods

`ClaudeAdapter` additionally exposes:

| Member | Returns | Consumer |
| --- | --- | --- |
| `getTeams()` | array of team metadata from `~/.claude/teams/` | `/api/teams`, `AgentManager._buildTeamMembers` |
| `getTasks()` | array of task metadata from `~/.claude/tasks/` | `/api/tasks` |

`server.js` calls these only when `claudeAdapter` is present. Other adapters do not need to implement them.

## Normalized session object

`getActiveSessions(activeThresholdMs)` must return objects with these fields. `AgentManager` (`src/application/AgentManager.js`) consumes them.

| Field | Type | Notes |
| --- | --- | --- |
| `sessionId` | string | Unique across providers. Codex, Gemini, Antigravity, Grok, Kimi, OpenCode, OMP, DeepSeek, and GLM (glm-cc-mcp) prefix with `codex-` / `gemini-` / `antigravity-` / `grok-` / `kimi-` / `opencode-` / `omp-` / `deepseek-` / `zai-`; Claude uses the raw uuid; subagents use `subagent-<agentId>`. Repository-only git sessions use `git-repo-<hash>`. |
| `provider` | `'claude' \| 'codex' \| 'gemini' \| 'antigravity' \| 'grok' \| 'kimi' \| 'opencode' \| 'omp' \| 'deepseek' \| 'zai' \| 'git'` | Adapter-backed sessions use the CLI/source provider id. Antigravity sessions (`~/.gemini/antigravity-cli/`) use `provider: 'antigravity'` with `underlyingProvider` resolved from the active model (`'gemini'` by default). Agents of the deepseek-cc-mcp MCP server use `provider: 'deepseek'`; agents of the glm-cc-mcp MCP server use `provider: 'zai'`. DeepSeek-backed OpenCode sessions still use `provider: 'opencode'` and expose DeepSeek through `model`. OMP sessions use `provider: 'omp'` and expose their underlying provider through `underlyingProvider` (z.AI GLM sessions carry `underlyingProvider: 'zai'` and `model` as either the prefixed `'zai/glm-5.3'` from `model_change` or the bare `'glm-5.3'` from later assistant messages; the registry resolves both). The registry can synthesize repository sessions with `provider: 'git'` for unpushed commit visibility. |
| `agentId` | string \| null | Provider-specific agent thread id; nullable for Gemini. |
| `agentType` | `'main' \| 'sub-agent' \| 'team-member' \| 'workflow-subagent' \| 'repository'` | Drives sprite/card grouping. Default `'main'`. Claude `Agent` launches always use `'sub-agent'`; their provider-specific kind is kept in `subagentKind`. Synthetic git sessions use `'repository'`. Workflow tool sub-agents use `'workflow-subagent'`. |
| `subagentKind` | string \| null | Fleet threads carry `'mcp'`. Antigravity subagents carry the `invoke_subagent` `TypeName`, swarm workers `'swarm'`. T3 Code delegates carry `'delegate'`. Claude subagents carry the kind supplied to an `Agent` launch (for example `'Explore'` or `'general-purpose'`), else the meta file's `spawnedAgentType` / `agentType`. It never replaces an `agentType` enum value. |
| `agentName` | string \| null | Human label when the provider exposes one (Codex `session_index.jsonl` `thread_name` with `agent_nickname` fallback, Claude team launch name, the newest job label on a Codex MCP, DeepSeek or GLM thread). Antigravity reads `annotations/<conversation-id>.pbtxt` (falling back to the `/rename` argument) only for conversations explicitly renamed via `/rename`, keeping child `Role` names otherwise. Claude subagents read `subagents/agent-<id>.meta.json` first (`name`, else the `Agent` launch description, else the meta `description`, which for a workflow helper is its label, such as `review:gpu`); the meta file is size-capped and malformed metadata is ignored. The `name` is the alias teammates address in `SendMessage`, so `sendMessages` edges resolve to bodies. |
| `userNamed` | boolean | `true` when the operator named the session. Claude: the session registry (`~/.claude/sessions/<pid>.json`) records `nameSource: 'user'` (a `/rename`), or the session is one T3 Code or Hobotnica runs (registry `entrypoint: 't3-code'` or `'hobotnica'`, launched under its thread title as `nameSource: 'auto'`) and its harness's state database marks its thread `titleRenamed`, when `name` and `agentName` take the thread's current title. Antigravity / Codex / GLM: a T3 Code or Hobotnica thread the operator renamed (see `antigravity.js` above). Derived registry names (`<project>-<suffix>`) and auto-generated titles stay `false`. The World always shows such a session's T4 name. Normalization defaults it to `false`. |
| `agentPath` | string \| null | Codex-only. A spawned thread's `agent_path` (for example `'/root/composition'`); its last segment is the name the orchestrator's `send_message` `target` addresses, so the client uses it as a chat alias. |
| `teamName` | string \| null | Explicit team membership: Claude main sessions through `~/.claude/teams/` inboxes, Claude subagents and teammates through the meta file's `teamName`. Never inferred from paths. |
| `agentColor` | string \| null | Claude-only. The colour name Claude assigned a teammate in its meta file (for example `'cyan'`). The client maps it to a house hue (`theme.js` `HARNESS_HUES`) for the teammate's sash and its sidebar crew-rail segment (FK-7); an unknown name falls back to the team-name hash. |
| `project` | string \| null | Absolute working directory. Gemini may resolve this from a SHA-256 hash and return null on failure. |
| `model` | string | Claude keeps the most recent real transcript model across virtual tool records and tail-window rollover. Without a recorded model, normalization uses the provider id. |
| `status` | `'active'` | Currently always `'active'`; idle/terminated transitions are inferred client-side by `AgentManager`. |
| `lastActivity` | number (ms epoch) | Latest of file mtime and any in-file timestamp. Sort key. |
| `lastTool` | string \| null | Most recent tool name. Claude retains the last inner tool and its input while a REPL or Poll call runs. |
| `lastToolInput` | string \| null | Compact summary of the tool's argument; truncated to ~60 chars. Shell `command`/`cmd` fields first drop leading `cd <dir> &&` / `cd <dir>;` hops and every `git -C <dir>` flag (`shared.js` `stripShellLocationPrefix`), so the summary carries the command, not the directory. |
| `lastMessage` | string \| null | Most recent assistant text; truncated. |
| `lastPrompt` | string \| null | Most recent user prompt, trimmed to 200 characters. Codex reads user rollout messages; OMP ignores system-reminder and advisory XML blocks. |
| `todos` | array | Current provider checklist, up to 64 `{ subject, status, phase }` items in declared order. Subjects are capped at 200 characters, statuses are `pending`, `in_progress`, or `completed`, and `phase` is either a label capped at 80 characters or `null`. Claude `TodoWrite` and Codex `update_plan` have no phase labels; OMP folds `todo` operations and preserves their phases. |
| `gitBranch` | string \| null | Provider-recorded git branch when present, capped at 256 characters. |
| `repoRoot` | string \| undefined | Added by git enrichment: the repository's main worktree path, shared by the main checkout, every linked worktree and every subdirectory session (see "Git event extraction"). Absent outside a repository. |
| `worktree` | `{ name, path, isMain }` \| undefined | Added by git enrichment with `repoRoot`: the checkout the session runs in; `isMain` is false for a linked worktree. |
| `tokenUsage` | object \| null | See "Token normalization" below. Registry normalization sets this to null when adapters omit token data. |
| `parentSessionId` | string \| null | Set on subagent / spawned-thread sessions: the session that launched this one. A nested Claude subagent names its real parent (`subagent-<parentAgentId>`, from its meta file) when that agent's transcript sits in the same `subagents/` directory, else the main session. |
| `headless` | boolean | Codex and GLM MCP runs. For Codex, true when `session_meta.source` is `'exec'` or `'mcp'` (`codex exec` or `codex mcp-server`, with no person attached; a spawned thread whose head copies a headless parent's `session_meta` is headless too). True for GLM MCP threads (`glm-cc-mcp`). |
| `rootSessionId` | string \| null | Claude-only (PV-15). The main session at the top of a subagent's crew (its `<sessionId>/subagents/` directory), equal to `parentSessionId` for a direct child. Consumers that group a whole crew under its lead (Dashboard `buildExecutionTree`, Claude inferred `taskProgress`) read `rootSessionId \|\| parentSessionId`. Null on main sessions. |
| `underlyingProvider` | string \| null | OMP-only. The hosted model provider (for example `'zai'`), from `model_change` records and assistant `message.provider`. |
| `reasoningEffort` | string \| null | Claude reads `low`, `medium`, `high`, `xhigh`, or `max` from the newest real model record. Missing or unrecognized effort gives null. Codex pulls it from `turn_context` / `event_msg`; OMP takes the latest `thinking_level_change` record (`low` / `medium` / `high` / `max`); DeepSeek takes the latest job's `effort` (`low` / `high` / `max`), GLM the same (`high` / `max`). Registry normalization sets this to null when adapters omit it. |
| `workflowId` | string \| null | Workflow run id (`wf_<id>`) for Claude Workflow tool sub-agents; null on Antigravity (which emits `workflowName` only) and other providers. |
| `workflowName` | string \| null | Human workflow name: Claude recovers it from the persisted run-script filename, and Antigravity emits it on workflow runs (without `workflowId`); null otherwise. Consumers must never group on `workflowName` alone. |
| `workflowPhase` | string \| null | Phase of the run a Claude workflow helper belongs to (its meta file's `workflowPhase`, at most 80 characters); null elsewhere. |
| `crewProgress` | object \| null | `{ started, done, failed, phase, source }` on a lead with a large job out: how many helpers started, answered and failed (`done + failed <= started`), finished ones included. `source: 'workflow'` (Claude) adds up the lead's running workflows from each run's `journal.jsonl` (`started` and `result` rows, read as they are appended; `phase` is the last one started); a helper that was stopped or closed on a provider error counts as failed, and so does every unanswered one once its run has ended. The last run's outcome stays for the active window. `source: 'hobotnica'` (Claude, Codex, GLM and Antigravity leads, `phase: null`) counts delegates by their latest run in `statev2.sqlite` while at least one is active: the batch that is out now, which a two-minute gap ends, without cancelled ones. |
| `crewCost` | object \| null | Claude-only `{ usd, agents, availability }` on a lead: what its own subagents cost at list rates, those that left the list included, and how many were counted. The adapter remembers each helper transcript's figure. One that went quiet before this server saw it whole is read back in the background, and until then, or when it cannot be read, `availability` is `'partial'` instead of `'observed'`. When `cost.includesSubagents` is set the lead's own `cost` already holds this figure: never add the two. |
| `compactions` | array \| null | Claude-only (Spec 04 §3.2). Oldest-first last 4 validated `system`/`compact_boundary` records in the scanned transcript window: `{ at, trigger, preTokens, postTokens, durationMs }` (`trigger` is `'manual' \| 'auto' \| 'unknown'`; `postTokens` and `durationMs` nullable; all other metadata redacted). Empty array `[]` means a scanned Claude session had zero boundaries in the window (never "never compacted"). `null` on all non-Claude providers or unsupported sessions. |
| `compactionCount` | number \| null | Claude-only integer count of every valid, deduplicated `compact_boundary` seen in the scanned window (`0` when `compactions` is `[]`; `null` whenever `compactions` is `null`). |
| `permissionMode` | string \| null | Claude-only. Latest `permissionMode` marker in the transcript tail window (`'default'` / `'plan'` / `'acceptEdits'` / `'bypassPermissions'`); `'plan'` means the session is in plan mode, anything else is act mode. Registry normalization sets this to null when adapters omit it. |
| `turnState` | string | What the session is doing, from its transcript: `'working'`, `'tool_pending'` (a tool call with no result yet), `'awaiting_input'` (the turn closed and the next move is the user's), or `'unknown'` when the adapter cannot tell. Derived via `turnState.js`; Claude, Codex, DeepSeek, GLM, Antigravity, Kimi Code, OMP, and OpenCode populate it from their recorded lifecycle. Grok closes a turn on its `turn_completed` update, and a later prompt, message chunk or tool call reopens it. An OMP reply with `stopReason` `error` or `aborted` closes its turn, as does an OpenCode newest message that carries an `error`. Claude also closes a turn on a `StructuredOutput` call that was answered without an error (how most workflow helpers end) and on Claude Code's `[Request interrupted by user]` row. Its `call-started` rows, which interactive sessions write long before the tool row, count as pending calls until the tool row or result arrives. A helper stopped mid-call reads `'awaiting_input'` once its workflow or `Agent` launch is reported ended, or once the lead's process is gone, and `SessionResidency` then lets it go. Gemini tool calls/results provide narrower coverage; unrecognized records stay unknown. Grok also reads the tail of `events.jsonl`: an unresolved `permission_requested` is an approval wait, and a `turn_ended` closes the turn. `scripts/tests/adapter-conformance.test.mjs` tables which states each provider can report. |
| `backgroundPending` | object \| null | Claude and Antigravity (PV-2). `{ count, kinds, since }` of the background work the session started and has not heard back from: async `Agent` launches and `SendMessage` resumes (`'agent'`), `Workflow` runs (`'workflow'`, from the launch result's `taskId` and `runId`), teammates (`'teammate'`), `run_in_background` Bash (`'bash'`) and Monitor watches (`'monitor'`). Each start's ids (`backgroundTaskId`, `agentId`, the Monitor `taskId`, the tool-use id) end when a harness `<task-notification>` quotes them with a status (queued, delivered mid-turn, or as a user record) or a `TaskStop` names them; a Monitor `<event>` without a status is not an end. Folded over the whole transcript with the aggregate. An agent or teammate counts while its own transcript is active, for up to 30 minutes of silence inside one open tool call (a long build writes nothing until it returns), and for up to 5 minutes of silence in an open turn between calls; a closed turn stops counting once its transcript goes quiet. A workflow launched by a process the registry still shows alive counts until its end notice, however quiet; without that evidence it counts while its journal or a helper without a result does, by the same rules. Agents and workflows run inside their lead's process, so none launched before the registry's `startedAt`, or before that process was seen gone, still counts. A shell or watch counts for at most 30 minutes. `since` is the oldest counted start. With `turnState: 'awaiting_input'` the client shows a WORKING-family "Waiting on crew", never COMPLETED and never an attention status, and after 60 s the lead takes a Tavern seat as a lead blocked on a pending `Agent` call does. Harness background MCP calls, which carry their task id only in free result text, are not tracked. Antigravity instead counts a lead's linked subagent and swarm conversations whose own turn has not closed, as `kinds: ['agent']`, and, while a live agy process holds the conversation, background `run_command` tasks whose `Task id "…" finished` / `was canceled` system message has not arrived, as `kinds: ['bash']` for at most 60 minutes. |
| `script` | object \| null | While Claude has a pending wrapper, `{ tool, description, since }` carries `REPL` or `Poll`, a sanitized one-line description (up to 120 characters, or null), and the wrapper call time in epoch ms. Poll inherits the most recent REPL description from its turn. |
| `pendingTool` | string \| null | Name of the unanswered tool call, when `turnState` is `'tool_pending'`. |
| `apiError` | object \| null | Claude, Codex, Antigravity, OMP, OpenCode, Grok, and the Codex, DeepSeek and GLM fleets. OMP: `{ kind: 'api_error', status, at }` for `stopReason: 'error'` (an `aborted` turn is no error). OpenCode: `{ kind: error.name, status, at }` from the newest message's `error` (`MessageAbortedError` is no error). Grok: `{ kind: 'turn_error', status: null, at }` for `turn_ended` with `outcome: 'error'`. Codex: `{ kind, status, at }` when the last turn closed on a `task_complete` that carries an `error` (`kind` is its `codex_error_info` name); the next turn clears it. MCP jobs: `{ kind: error_kind, status: null, at }` from the latest job's `failed`, `timeout`, or `crashed` finish record (a `cancelled` job is no error); a running GLM job uses Claude's rule below. Antigravity surfaces trailing `ERROR_MESSAGE` steps (`rate_limit` / `stream_error` / `api_error`) when no pending call or later planner step clears them. Claude: `{ kind, status, at }` when the newest assistant record is Claude Code's own API-error record (`isApiErrorMessage`, its `error` kind such as `'server_error'`, the HTTP `apiErrorStatus`) with nothing after it: the turn is over (`turnState: 'awaiting_input'`) and the client shows ERRORED until the next turn. The record never names the model and its text never speaks; `lastMessage` keeps it for the errored row. |
| `pendingSince` | number \| null | ms epoch the pending call was issued. Orders unresolved calls; elapsed time never proves an approval prompt. |
| `waitReason` | string \| null | Why the session is blocked on a person: `'question'`, `'approval'`, or `'plan_review'`. Null when a pending tool is judged to be merely executing. A Codex `openQuestion` also sets `'question'` while `turnState` stays `'working'`. Registry normalization clears a `'question'` or `'plan_review'` (with `openQuestion` and `awaitingSince`) on a session with `parentSessionId` or `headless`: it is addressed to whoever launched the session, not to a person. `'approval'` stays, since the host CLI shows a permission prompt to a person whichever agent raised it. |
| `openQuestion` | object \| null | Codex-only (PV-6). `{ since, count }` for `request_user_input_async` calls that no later user message answered: the call returns `{accepted}` at once and the model keeps working, so it is never a pending tool. A `<send_user_message_question_reply` or any other user message, or the turn's end, clears it. While set, `waitReason` is `'question'`, `awaitingSince` is `since`, and the client shows WAITING_ON_USER (unless the session is a subagent or headless; see `waitReason`). Read from the file's current turn (`readTurnTracker`), not the tail window. |
| `awaitingSince` | number \| null | ms epoch the session started waiting on the user (or closed its turn). Orders the attention queue. |
| `turnStartedAt` | number \| null | Epoch ms when the current turn started. Claude retains the prompt time in the transcript aggregate. While a large append scans, the adapter keeps the previous turn and its clock together if the file identity and append guard still match. On a first scan or file replacement, the clock can be null until the scan reaches a prompt outside the tail. A late-written meta notice stamped before the last assistant record leaves the turn closed. A newer wake starts another turn. |
| `sessionEndedAt` | number \| null | Explicit session end, ms epoch; distinct from a completed turn. OMP reads `custom.session_exit`; Antigravity reads a `/exit` or `/quit` history entry newer than the conversation's last step; Claude records a registry process exit on Linux or receives an opt-in `SessionEnd` hook. A newer user/assistant message (OMP) or session/turn-start hook clears it on resume. Ends immediately remove village presence through the existing gate staging; mere roster absence still uses the 90-second grace. Other providers default to null. |
| `lastTurnDurationMs` | number \| null | Duration of the last completed turn. Claude reads `system` `turn_duration` records; Codex reads `task_complete` `duration_ms`, else the span from that turn's own `task_started` to its completion. A Codex duration belongs to the turn `turnStartedAt` names (RG-4): a new `task_started` clears it and a `turn_aborted` has none, so a later turn never re-reports an earlier one's. A Claude duration does too: the prompt that moves `turnStartedAt` clears it until that turn's own `turn_duration` lands, so a turn paused on a question or aborted reports none. DeepSeek and GLM read the latest job's `finished` `duration_s`. Other providers default to null. |
| `settledAt` | number \| null | Added by `services/sessionResidency.js` to a finished lead whose Hobotnica or T3 Code thread the operator settled, archived or deleted after this turn began, ms epoch. Such a lead no longer reads as “your move”. |
| `resident` | boolean | True when residency serves a retained observation after the provider stops reporting a session. A retained finished lead is not marked: its closed turn stays true however long it is quiet. A live registry-backed Claude main stays fresh with `resident: false` beyond the activity window. |
| `dialogue` | object \| null | Provenance-tagged speech built by `dialogue.js`: `{ text, full, kind, source, authorship, fidelity, redacted, observedAt, actionId }`. `kind` is `intent`, `plan`, `thinking`, or `assistant`; `text` is capped at 80 characters and `full` at 400. Claude projects narration blocks at 200 characters and ends a cut block in `…`, so `full` never passes a cut sentence off as whole. Only model-written text qualifies; lines older than 90 seconds are dropped. Null when nothing qualifies — the world stays silent rather than inventing a line. |
| `workingSet` | array | Up to 16 `{ path, op, at, source }` file observations (`op` is `read` or `write`, `source` is `transcript`, `hook`, or `push`), newest first. Claude, Codex, OMP, Antigravity, GLM, and Hobotnica push telemetry populate it; see the `omp.js` note above. `[]` when omitted. |
| `waveId` | string \| null | Optional Hobotnica wave identifier (`<= 128` chars) carried on pushed/overlaid sessions; `null` otherwise. |
| `supersedes` | string \| null | Optional canonical `sessionId` of an earlier villager replaced by this successor session, so the client transfers selection, pins, and `#agent=` cleanly. |
| `hobotnica` | object \| null | Optional bounded Hobotnica thread identity (`{ instanceId, threadId, childThreadId, subagentId, parentThreadId, waveId }`, never URLs) enabling `"Open in Hobotnica ↗"` focus relay. |
| `taskProgress` | object \| null | Claude-only `{ done, total, source }`: `source: 'exact'` from the `~/.claude/tasks/` group of the session, `'inferred'` from its child sessions, where a closed turn without an error is done. `crewProgress` is the exact count for workflows and delegates. |
| `tasks` | array | Claude-only task summary, up to 12 `{ subject, status }` items. `[]` when omitted. |
| `sendMessages` | array | Claude and Antigravity sender→recipient edges from `SendMessage` (`send_message` / `post_message` `@mention` in Antigravity) tool calls; the carrying session is the sender. Up to 10 most recent edges of `{ recipient, messageType, summary, ts }`: `recipient` is the raw alias or target UUID from the tool input (match against `agentName`/`name`/`agentId`), `messageType` is the tool input `type` (default `'message'`), `summary` is truncated to 80 chars or null, `ts` is the transcript entry timestamp. Edges without a resolvable recipient (e.g. `shutdown_response` replies keyed by `request_id`) are skipped. Registry normalization sets this to `[]` when adapters omit it. |
| `gitEvents` | array | Backend-extracted git `commit` / `push` events from raw tool records. Registry normalization sets this to `[]` when adapters omit it. Dry-run events are omitted. Events include `id`, `type`, `project`, `provider`, `sessionId`, `sourceId`, `ts`, and `commandHash`; `command`, `targetRef`, `success`, `exitCode`, and `completedAt` are optional metadata when the adapter can derive them. |
| `lastResults` | array | Up to 5 most recent provider-reported outcomes of calls that already finished, newest first: `{ id, tool, detail, exitCode, exitCodeSource, durationMs, completedAt, source, location, noOutput }`. See "Command results" below. Registry normalization sets this to `[]` when adapters omit it. |

### Detail-only fields

`getSessionDetail` can add two fields that the session list never carries. `normalizeDetail` sets both to null when an adapter omits them.

- `finalMessage`: `{ text, truncated }`, the model's last message of the last closed turn, with its line breaks and Markdown. `dialogue.js` redacts it like `dialogue` before cutting it at 12,000 characters. It stays while a newer turn runs. It is null when that turn left no message, when no closed turn is in the read window, or when `CLAUDEVILLE_DIALOGUE_SOURCES` excludes `assistant`. Claude, Codex, Antigravity, Grok, DeepSeek, and GLM MCP threads populate it.
- `resumeCommand`: a shell line that reopens the session, such as `cd '/repo' && claude --resume <id>`. `lib/resumeCommand.js` quotes the folder and accepts only plain-word ids. Claude, Codex, Antigravity, Grok, OpenCode, and OMP populate it. It is null for subagents, headless runs, and T3 Code or Hobotnica delegates, and for providers whose CLI cannot reopen a session by id.

### Command results

`lastResults` answers a question invocation cannot: how a call ended. A record
exists only where the provider wrote one down.

- **Codex** — `item_completed` records of type `CommandExecution` (`codex.js`). `exit_code` may be absent on an interrupted command; `exitCode` is then `null` and the outcome stays explicitly unknown. Items carry `command` as argv (`[".../bash", "-lc", "<script>"]`); `detail`, `lastToolInput` and the tool-history row summarize the script past any `cd <dir> &&` hop, as Claude's `Bash` summaries do.
- **Kimi Code** — `tool.result` loop events carrying an exit code, or an explicit `isError`/`is_error`/`error` flag (`kimi.js`). A result that only carries output is not an outcome and produces nothing.
- **OpenCode** — tool parts with a numeric `state.metadata.exit` (`opencode.js`).
- **OMP** — `toolResult` records paired with their `toolCall` id inside the bounded transcript tail (`omp.js`). An explicit `isError` flag maps to exit 1 or 0; an absent flag leaves `exitCode: null`. Unpaired results and still-open calls are not published.
- **Claude** — `tool_result` blocks paired with their `tool_use` id inside the cached transcript tail (`claude.js` `getClaudeToolResults`, reusing `claudeToolCompletion`). Both wrapper tools and flag-only virtual successes of non-shell tools are omitted. Within a tied burst, failures take the first slots, followed by successes, each newest in file order first. Only an explicit `is_error` flag is a claim: `true` with `Exit code N` in the result text gives `N` (`exitCodeSource: 'exit'`), `true` without a code gives 1 and `false` gives 0 (both `'flag'`). A result with no `is_error` (most `Read`/`Edit`/`Agent` successes) claims nothing and produces no record. Background commands (`run_in_background`, `backgroundTaskId`) and async agent launches (`isAsync`) report only that something started, and interrupted (`toolUseResult.interrupted`) or user-rejected calls never ran to an end; none of them is published. Unpaired results and still-open calls are not published either.
- **Gemini, Grok, DeepSeek** — no result record is published (a DeepSeek transcript's `ok` says only that the tool did not throw). Nothing downstream may synthesize one.

`exitCodeSource` says where the number came from: `'exit'` is a process exit status the provider wrote down (Codex `exit_code`, OpenCode `metadata.exit`, a Kimi Code exit code, Claude `Exit code N`); `'flag'` is derived from a boolean error flag (OMP `isError`, a Kimi Code error flag, Claude `is_error` without a code). It is `null` whenever `exitCode` is `null`. A consumer that must not mistake a harness refusal, a permission denial or an `Edit` miss for a failing command should require `'exit'` for the failure side, except where a flag is the provider's only outcome record: OMP (no exit codes at all) and Kimi Code (a result that carried no code). There a flagged failure still rings "Command failed" and can open a mend (RG-11, `OutcomeSignals.flagIsFailure`); a Claude flag never does.

`location` says where the call ran, as an 8-hex fingerprint (`toolResults.js` `toolResultLocation`): the working directory the provider recorded (the Codex item's `cwd`, the Claude transcript entry's `cwd`) plus the `cd <dir>` hops and `git -C <dir>` flags the summary drops (`shared.js` `shellLocationOf`). `cd packages/api && npm test` and `cd packages/web && npm test` share the summary `npm test` but not the location, so the Mended Mark never pairs them. `null` when the call names no location (Kimi Code, OpenCode and OMP do not publish one yet). `noOutput` is `true` when the call printed nothing besides Claude's `Exit code N` line (Codex: an empty `aggregated_output`/`stdout`/`stderr`), `false` when it printed something, and `null` when the record does not say; a search that exits 1 printing nothing found no match and is no failure (`OutcomeSignals.toolResultOutcome`).

`id` is derived from provider, session, and call identity in `toolResults.js`, so
re-reading the same transcript yields the same id and consumers deduplicate
across polls instead of stamping a completion twice. Providers without a call id
fall back to the recorded completion time plus the call's own shape — still read
from the record, never from receipt time. `durationMs` is the provider's own
duration or the span between the call and its result in the same transcript;
`completedAt` is required and an entry without one is dropped. `detail` is the
existing bounded tool-input summary (≤ 80 chars) and carries the classification
the world uses to place the result at a building. The list is capped at
`TOOL_RESULT_LIMIT` (5) per session, deduplicated by id and sorted newest first
by `normalizeToolResults`, so a busy session cannot grow the list payload.

A tool disappearing from a transcript tail is not a result, and neither is a
session leaving the roster. The client mirrors this cap in `Agent.lastResults`
and emits one `tool:result` event per newly observed id
(`character-mode/AgentEventStream.js`).

### Registry presence and MCP lineage

On Linux, Claude main sessions read `~/.claude/sessions/<pid>.json`. The filename, PID and process start ticks must agree. A live process keeps a quiet main present whatever its state (`busy`, a recognized `waiting`, or `idle` at the prompt), at cold start too; it departs when the process exits. An `idle` record also settles an ambiguous turn, and one left open by a call that only logged its start or began before the process did. The adapter checks the process independently of file updates. Claude Code removes the PID file as it quits: a file last seen with a live process is followed until that process is gone, and the observed exit is retained for the active window. Malformed records, unavailable process identity, or a status superseded by transcript evidence yield no lifecycle signal. Registry waits publish only `approval`, `plan_review`, or `question`. The transcript supplies recorded tools and inputs. Alongside a newer registry observation, a compatible pending hook can supply redacted `promptDetail` and mirror a real pending call into `lastTool` and `lastToolInput`.

Codex reads the last 4 MiB and 8,000 lines of `~/.local/state/codex-cc-mcp/journal.jsonl`. Set `CLAUDEVILLE_CODEX_STATE_DIR` to override the source, or use the fleet's `CODEX_CC_STATE_DIR`. A finish names the thread directly. For a journal job without a thread id the adapter checks the opening `thread.started` event in the first 4 KiB of its events file. Matching rollouts take the job label and terminal status.

For Codex, GLM and DeepSeek, a Claude launch result naming the job or a verified owner process chain to a Claude registry entry or team lead supplies `parentSessionId`. Confirmed links stay in a bounded in-memory cache after the lead exits. An unmatched thread keeps its own row. If the journal changes during a read, the adapter serves the last verified jobs and retries on its next scan. GLM and DeepSeek detail responses include up to three journal jobs, newest start first, even before the transcript exists.

### Observation and signal certainty

Public `sessionId` remains the filename-derived dashboard identity. Hooks are keyed by provider and source ID; matching also considers `sourceSessionId`, `agentId`, and the unprefixed public ID. Gemini supplies its JSON `sessionId` as `sourceSessionId`; Codex retains its actual thread ID in `agentId`. Identical raw IDs from different providers never share overlays.

Sessions and details expose `freshness: { state, observedAt, ageMs }`. A successful provider scan is `fresh`; a session observed exactly as on the previous successful scan keeps that freshness object, so `observedAt` is when its current content was first observed and an unchanged villager never reads as changed on the wire (SV-5). An actual empty result removes that provider slice. Failed discovery/read keeps the last good slice `stale` for at most 60 seconds from the last successful scan, with `observedAt` set to that scan. Detail failures use the same bound and then return `state: 'unavailable'`. Dirty-cache invalidation preserves this backup. A missing provider is unavailable, and successful recovery clears staleness. Residency never extends degraded provider retention; ordinary unresolved residents carry stale observation metadata.

`signalCertainty` is `observed`, `inferred`, or `unavailable`; `signalObservedAt` gives its timestamp and `signalStale` marks a last observation. A pending ordinary tool remains work however long it runs. Explicit question/review tools, registry waits, and approval hooks supply waiting evidence. Exact unanswered hook approvals remain last-observed waits after the 10-second fresh window, until a resolving hook/newer recorded turn or a bounded 30-minute expiry. Explicit `SessionEnd` hooks retain `sessionEndedAt` under the same bound until a session/turn-start hook or newer recorded turn, preventing ordinary overlay expiry from resurrecting an ended session. Other hook overlays stop merging after 10 seconds and expire after 30 seconds. Gemini text and Grok message chunks alone do not assert a completed turn. A Claude `SubagentStop` arrives under the lead's session id, so it never closes the lead's turn.

Claude quota utilization is provider-qualified pressure, never evidence of enforcement. Session `rateLimit: { enforced: true }` carries an observed rejection (including Claude `stop_reason: 'rate_limited'`). Account-wide enforcement also requires matching provider and explicit account ID. An unanswered question/approval remains the primary status.

Codex account quota (SV-6, PV-7, SG-3) comes from `token_count.rate_limits` in the 500-line token window. It includes the `primary`/`secondary` windows (`used_percent`, `window_minutes`, `resets_at` in epoch seconds), `credits` (`balance` is a decimal string) and `rate_limit_reached_type`. The adapter keeps the newest observation per `session_meta.creator_account_id` and up to two timestamp-ordered balance readings per account and `limit_id`. Conflicting balances at the same timestamp and unlimited readings break a comparison. The first scan checks up to eight recent rollout tails, including when no sessions are live. `getRateLimitObservation()` supplies the newest quota and any comparable balance change to `services/usageQuota.js` for `/api/usage.codex` ([local API](../../docs/local-api.md)). Account and limit identifiers stay private. The account LIMIT belongs only to account surfaces (decision Q3).

### Git event extraction

`gitEvents.js` extracts only high-signal repository events from raw tool commands:

- `git commit`, `git push`, `git pull` and `git fetch` (plus `gh pr|issue|release create`, `gh pr merge`, and `gh release edit` when it publishes a prior draft) are included. Dry-runs, help and commit status modes (`--short`, `--porcelain`, `--long`) are omitted.
- A command is parsed as a shell script: `&&`/`||`/`;`/`|` chains, subshells, `bash -c`/`sh -lc` wrappers, `env`/`time`/`timeout`/`command`/`nice`/`sudo` prefixes, redirections and heredocs (whose bodies are data, never commands). A command value may itself be an argv array (legacy Codex `function_call` arguments, OpenCode `input.command`): a `-lc`/`-ic`/`-c` element carries the shell payload only when argv[0] names a shell, else every element joins as one quoted shell word, so argument data stays data. Each event records the directory it ran in (`cwd`, after `cd`, `git -C`, a tool `workdir`, Codex `item.cwd` or the Claude transcript's `cwd`) and the repository identity of that directory: `repoRoot` (the main worktree; one value for the main checkout, every linked worktree and every subdirectory), `checkout` and `worktree: { name, path, isMain }`. Sessions carry `repoRoot` and `worktree` too.
- The call's exit status belongs to the segment that ran last; a segment's own output (`[branch sha] subject`, `! [rejected] main -> main`) always wins, so `|| true` cannot launder a rejected push. A commit is emitted only when it can have been created: never for a failed exit, `nothing to commit` or a segment that did not run. Observed commits carry `sha`, `branch` (or `detached`), `label` and `attribution: 'observed'`.
- Pushes carry `refs: [{ src, dst, status, sha? }]` (source branch first; `HEAD` resolves to the branch checked out where the push ran), `status`, `reason`, `tagsOnly`/`tag` and `deleted`. Branch, worktree and tag state read at the first observation is frozen by event id, so re-parsing a transcript never re-labels an event.
- Completion data: Claude (`is_error`, `Exit code N`, `toolUseResult`), Codex (`item_completed` `CommandExecution`, older `exec_command_end`), OpenCode (`metadata.exit`) and Kimi Code report outcomes. Gemini, Grok, Kimi v1 and OMP carry no completion data; their events keep `confidence` 0.85 and no `success`. The Harbor reads an event with no outcome as still pending: its pull, fetch or PR sails nothing, and its commit docks only once its sha or a repository scan shows the commit exists. A forge command that only arms a later outcome — `gh pr merge --auto`, `gh release create --draft` (flag spellings include `-d` and `=true`/`=false`; a quoted value like `--subject "--auto"` is a value, not a flag) — reports no outcome even on its own exit 0: the merge or release it enabled may never happen, though output reporting the merge itself done (`Squashed and merged pull request …`) lands it. `gh pr merge --disable-auto` only cancels a pending auto-merge and emits nothing; `gh release edit` counts only when it publishes a prior draft (`--draft=false`). `stderr` is capped at 2 KB (push events keep only push output lines).
- A command whose directory cannot be known (a `cd`/`-C`/`--git-dir`/`workdir` target that is a shell variable or command substitution, `cd -`, or a path that does not exist or is not a repository) yields `unresolved: true` and no `repoRoot`; it is never attributed to the session's repository, and enrichment drops it from session output, as it does events whose repository has since disappeared.
- Parsing is best-effort and command-string based; do not treat events as an authoritative audit log.

Adapters attach `gitEvents` to active session objects. `/api/session-detail` and `POST /api/session-details` currently focus on tool history, messages, tokens, and the closing message, so consumers that need git events should read them from the session list data.

Git enrichment scans each repository once (keyed by `repoRoot`, from any session, worktree or subdirectory in it, and from repositories an observed command ran in). One `for-each-ref` lists every branch and remote-tracking ref; one `git log --source <branches> --not --remotes` lists unpushed commits on the checked-out and recently committed branches (at most 24; past that, branches with nothing unpushed are dropped first by one `rev-list`, and any unpushed branches still left out are counted in `truncatedBranches` on `/api/perf`) (`source: 'git-upstream-status'`, `attribution: 'scanned'`, with `author` and `coAuthors` from `Co-authored-by` trailers, and `branches` listing every scanned local branch that contains the commit; detached-HEAD roots add commits on no branch with `detached: true`). The log is skipped while no tip moved, and a warm poll whose ref signature is unchanged launches no subprocess. Work that reached the default branch (`origin/HEAD`, else `origin/main` or `origin/master`) under other shas counts as landed and is never listed: a squash merge, when at some commit on the default branch's first-parent line since the merge base (its tip included) every file the branch changed read exactly as on the branch tip (one `diff --raw` for the branch's files and blobs, one pathspec-limited `log --first-parent --raw` replayed in order; so a pushed pull request squash-merged, edited on main later and pruned does not dock again), and a rebase merge or cherry-pick, per commit whose patch the default branch carries (`rev-list --cherry-mark`). Each branch is settled once per (branch tip, default tip). When commits leave the list, a remote-tracking ref containing the old tip, or that landing, makes it a push (`git-upstream-transition`, `synthetic: 'transition'`, `landedShas`, timed from the remote-tracking reflog); otherwise it is a `type: 'rewritten'` event (`oldShas`, `replacements` for amend/rebase). A reset is never a push. Recent `update by push` reflog entries also replay departures after a server restart (first scan after a start only). An observed successful push takes the `landedShas` of its matching transition; an observed commit that a remote already contains (or that landed as above), with no departure covering it, gets a `synthetic: 'inferred'` push. Observed commits that are not cargo retire as `rewritten` (with `oldIds`) and leave the session: shas no ref reaches (amended or reset away), shas the repository does not have, and sha-less commits that a later scan cannot match. There is no current-HEAD fallback. For a linked worktree, the server's git-state probe watches both the worktree's own git dir and the shared ref stores in its common dir, where a push from the worktree lands.

Repository identity (`resolveRepoIdentity`) reads the filesystem only (`.git` walk-up from the realpath, `commondir`, `core.worktree` for submodules) and launches no subprocess; a hit is cached and revalidated by the `.git` stamp, a miss is not cached. The subprocess budget: a warm poll launches none (`harbor-ingest-repos.test.mjs`), and a push costs about eight (ref listing, log, containment) plus at most three per unpushed branch when the default branch moved (the landing check).

Git enrichment diagnostics are exposed through `/api/perf` as `gitEnrichment`, including project counts, git command counts, elapsed time, cache hits, errors, and timeouts. Set `CLAUDEVILLE_DISABLE_GIT_ENRICHMENT=1` before starting the server to disable inferred git enrichment for diagnosis without changing provider parsing.

### Token normalization

Token data may appear under any of three keys depending on the call site:

- `tokenUsage` — canonical, set by adapters on `getActiveSessions` and `getSessionDetail`.
- `tokens` — alternate alias used by some session fixtures.
- `usage` — the raw provider field, kept as a fallback when `tokenUsage` is absent.

Within any of those, the consumer reads sub-fields under multiple aliases:

- input: `input_tokens` / `inputTokens` / `prompt_tokens` / `promptTokens` / `total_input_tokens`
- output: `output_tokens` / `outputTokens` / `completion_tokens` / `completionTokens` / `total_output_tokens`
- cacheRead: `cached_input_tokens` / `cache_read_input_tokens` / `cacheReadInputTokens`
- cacheCreate: `cache_creation_input_tokens` / `cacheCreationInputTokens`
- reasoningTokens: `reasoning` / `reasoning_tokens` / `reasoning_output_tokens` / `reasoningOutputTokens` / `tokens_reasoning`

Reasoning-token semantics differ per provider, so usage objects carry a `reasoningInOutput` boolean alongside `reasoningTokens`:

- OpenCode stores `tokens_reasoning` separately from `tokens_output` (message totals sum input + output + reasoning + cache), so reasoning is extra billable spend and `estimateCost` prices it at the model's output rate.
- Codex `output_tokens` already includes `reasoning_output_tokens` (`total_tokens` = input + output), so the Codex adapter sets `reasoningInOutput: true` and cost estimation skips reasoning to avoid double pricing; the field remains available as an output breakdown.

Claude Code may repeat a message's usage on several content blocks. The aggregate counts each recent message id once and applies corrections to its contribution. Usage and model history skip virtual records and stub models. The last real usage record supplies `contextWindow`.

Claude counts both cache-write durations in `cacheCreate`. Its `cacheCreate1h` subset costs twice the model's input rate. Remaining writes use the model's five-minute `cacheCreate` rate, including transcripts that omit the split. A valid `cost-state` sets `cost.source` to `provider`. Billable usage after it adds a registry estimate and sets the source to `mixed` until the next provider total. Before the first provider total, the source is `estimate`. A `cost-state` total already covers the session's subagents, which also have rows of their own, so `cost.includesSubagents: true` marks it when the session has subagent transcripts: adding the lead and its crew would count the crew twice. A process that died before writing its total leaves its spend out of the next one. A total therefore never lowers the running figure, and when it falls more than 2% below the lead's own usage plus its `crewCost`, the cost carries `availability: 'partial'` instead of `includesSubagents`.

The fallback chain exists because providers rename fields between releases (Codex switched to cumulative `token_count` events; Gemini varies between camelCase and snake_case; OpenCode stores cumulative totals in SQLite columns). Adapters absorb the variance so the UI does not need provider-specific conditionals.

Normalized browser usage and server cost carry `availability: 'observed' | 'partial' | 'unavailable'`. Input and output observations, including explicit zero, are billable coverage; a missing split is partial, and missing usage is unavailable. Numeric DTO slots may remain zero for arithmetic compatibility, so availability must accompany totals. Grok context occupancy explicitly has unavailable billable usage. Unavailable estimated cost is `usd: null` / `estimatedCost: null`, while observed zero remains zero. Mixed totals must disclose missing or partial coverage. Provider-reported cost remains an observed cost even if token coverage is unavailable.

### Model identity and pricing

Adapters pass provider model strings into the canonical registry at `../src/config/models.json`. The committed `models.generated.js` supplies synchronous server-side resolution via Node's native `require(esm)`; never edit it directly. Identity, pricing, context window, and mood belong in the registry, while effort/accessory rendering policy remains in `../src/presentation/shared/ModelVisualIdentity.js` keyed by `modelClass`. Probe a raw string with `npm run models:resolve -- <provider> <model>` before and after changing the registry.

## `getWatchPaths()` shape

`getWatchPaths({ sessions, activeThresholdMs })` receives the adapter's current sessions and returns an array of:

```js
{
  type: 'file' | 'directory',
  path: string,
  filter?: string, filters?: string[],     // directory events: filename must end with one of these
  scope?: 'active' | 'recent' | 'discovery' | 'static', // default 'discovery'
  kind?: string, sessionId?: string, project?: string, // targets dirty-cache invalidation
  probe?: boolean,                         // also stat-probe this path every scheduler tick
  dynamic?: boolean,                       // default: true for active/recent scope
  priority?: number, activity?: number,    // order dynamic paths under the cap
}
```

`server.js` canonicalizes and merges descriptors per `type:path` in `canonicalizeWatchDescriptors()`, then:

- Every path gets a shallow `fs.watch`; `recursive` is ignored. Return the exact active files and their parent directories instead of a deep root.
- Stable (`discovery`/`static`) paths are always watched. Dynamic (`active`/`recent`) paths are watched only while a WebSocket client is connected, retire 15 seconds after the last one leaves, and are capped at 512 by priority, then activity (`CLAUDEVILLE_WATCH_DYNAMIC_CAP`).
- `probe: true` paths are compared by `stat` signature on every 2-second scheduler tick while a client is connected (cap 1024, `CLAUDEVILLE_WATCH_PROBE_CAP`); a change marks the matching provider data dirty.
- A missing path is retried with backoff (200 ms doubling to 5 s, eight attempts); a watcher that errors falls back to bounded signature scans.
- Directory events whose filename matches no filter are ignored; relevant events mark provider data dirty and trigger a debounced (100 ms) broadcast.

The 2-second scheduler in `startFileWatcher()` also runs git-state scans and a 30-second watch-topology reconciliation; it broadcasts only when WebSocket clients are connected.

## How to add a provider

1. Create `claudeville/adapters/<name>.js` exporting a class that implements the contract above. Use the existing adapters as templates — they all follow the same module-private parser helpers + adapter class layout.
2. Register the new instance in `claudeville/adapters/index.js`. Add the require and append to the `adapters` array.
3. Confirm the registry metadata exposes the provider's detail/watch support. `server.js` derives valid detail providers from the registry.
4. Confirm `isAvailable()` returns `true` only when the provider's home directory exists. Do not throw on missing files — return `false` or an empty array.
5. Confirm `getWatchPaths()` returns valid descriptors (shape above). Prefer exact active files and shallow directories with `filters` over deep roots or one watcher per historical file.
6. Add redacted synthetic fixtures under `scripts/adapters/fixtures/<name>/` and follow Track A in [`docs/agent-provider-addition.md`](../../docs/agent-provider-addition.md) for registry, identity, and doc surfaces.
7. Validate:
   - `node --check claudeville/adapters/<name>.js`
   - `npm run check:adapter-fixtures`
   - `npm run verify:server`
   - With the server running (`npm run dev`), `curl http://localhost:4000/api/providers` lists the provider and `curl http://localhost:4000/api/sessions` returns its normalized sessions.

## Per-provider mini-fixtures

These show the minimal shape each adapter's parser reads. Real files are longer; only the documented fields are required.

### Claude — `~/.claude/history.jsonl` (one line per turn)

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

Subagent files at `~/.claude/projects/<encoded-project>/<sessionId>/subagents/agent-<id>.jsonl` sit in one flat directory per main session, nested helpers included. Each `agent-<id>.meta.json` names its launch: `toolUseId` is the launching `Agent` call, matched in the launching transcript (the main thread's, or the agent's that `parentAgentId` names), with `spawnDepth` beside them; a teammate's meta carries neither id. A child whose meta records no `toolUseId` (and is no teammate) falls back to hashing its first prompt against the main thread's launches, memoized per file identity (`claude/nested-*.jsonl`). The files follow the standard Claude message-event JSONL schema; the adapter reads `message.role`, `message.content`, and `usage` blocks from each line. Only `user` and `assistant` records are turns: the `api-request-blob` copies of API messages (a `message.role`, no timestamp and, in subagent files, no `isSidechain`) and the `api-request`/`api-request-shape` bookkeeping lines never contribute a message (`claude/api-request-blob*.jsonl`).

Workflow tool sub-agents use the same JSONL schema but live one level deeper, grouped per run id: `~/.claude/projects/<encoded-project>/<sessionId>/subagents/workflows/<wfRunId>/agent-<id>.jsonl`, each with an `agent-<id>.meta.json` sidecar whose `description` and `workflowPhase` are the label and phase the Workflow runner shows. `journal.jsonl` beside them logs each agent's start and result. The workflow name comes from the run script at `<sessionId>/workflows/scripts/<workflowName>-<wfRunId>.js`. The adapter tags these sessions `agentType: 'workflow-subagent'` with `workflowId` / `workflowName` / `workflowPhase`, names them by label, and keeps a quiet orchestrator parent "active" off its (possibly nested) children's mtimes.

### Codex — `~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl` (one line per record)

```jsonc
// shape only — fields the adapter reads
{"type":"session_meta","payload":{"id":"thr_01J9X...","cwd":"/Users/me/code/proj","model":"gpt-5","agent_nickname":"plan-bot","agent_role":"main"}}
{"type":"turn_context","payload":{"model":"gpt-5","effort":"medium"}}
{"type":"response_item","payload":{"type":"function_call","name":"shell","arguments":"{\"command\":\"ls\"}"}}
{"type":"response_item","payload":{"type":"message","role":"assistant","content":[{"type":"output_text","text":"Done."}]}}
{"type":"event_msg","payload":{"type":"token_count","info":{"total_token_usage":{"input_tokens":12000,"output_tokens":340,"cached_input_tokens":8000},"last_token_usage":{"total_tokens":420},"model_context_window":200000},"rate_limits":{"primary":{"used_percent":100.0,"window_minutes":10080,"resets_at":1793600373},"secondary":null,"credits":{"has_credits":true,"unlimited":false,"balance":"2510.33"},"rate_limit_reached_type":null}}}
```

`session_meta` also carries `creator_account_id`, the key for the account quota above.

Renamed Codex sessions are read from `~/.codex/session_index.jsonl`:

```jsonc
{"id":"thr_01J9X...","thread_name":"plan-bot","updated_at":"2026-05-19T11:30:51.337Z"}
```

The adapter reads `session_meta` from the first metadata lines, prefers `session_index.jsonl` names when available, and reads tools/messages/usage from the last 50–500 lines. The current turn comes from the file itself (`readTurnTracker`, PV-10/PV-6): a cold scan back-scans to the newest `task_started` (at most 32 MB), later scans fold only appended bytes, both cached by file identity, so a restart never reads a long turn as done and an open `request_user_input_async` question survives the tail window (`codex/cold-long-turn.jsonl`, `codex/async-question*.jsonl`). Before a rollout's first `token_count`, `contextWindowMax` borrows the window its model last reported in another rollout (PV-14: gpt-6-astra 258,400, gpt-6.1-sol 475,000), not the registry's 1.05M. The session detail borrows it too, for the model its head names, and never records one (the head names the opening model, which a switch may have replaced).

### Gemini — `~/.gemini/tmp/<projectHash>/chats/session-*.json` (one JSON object per file)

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

`projectHash` is `sha256(cwd)`. The adapter attempts to reverse-map known candidate paths back to a real `project` string.

### Kimi legacy — `~/.kimi/sessions/<project_hash>/<session_uuid>/wire.jsonl`

```jsonc
// shape only — fields the adapter reads
{"timestamp":1737567890,"message":{"type":"ToolCall","payload":{"function":{"name":"Shell","arguments":"{\"command\":\"ls\"}"}}}}
{"timestamp":1737567891,"message":{"type":"ContentPart","payload":{"type":"text","text":"Done."}}}
{"timestamp":1737567892,"message":{"type":"StatusUpdate","payload":{"token_usage":{"input_other":100,"output":20,"input_cache_read":50,"input_cache_creation":0},"context_tokens":170,"max_context_tokens":262144}}}
```

The adapter resolves project hashes from `~/.kimi/kimi.json` and common local work directories, then reads `state.json` for a user-facing title when present.

### Kimi Code — `~/.kimi-code/sessions/<workspace>/<session_uuid>/agents/<agent>/wire.jsonl`

```jsonc
// shape only — fields the adapter reads
{"type":"context.append_loop_event","time":1737567890000,"event":{"type":"tool.call","name":"Bash","toolCallId":"call_123","args":{"command":"ls"}}}
{"type":"context.append_loop_event","time":1737567890500,"event":{"type":"tool.result","toolCallId":"call_123","result":{"output":"ok"}}}
{"type":"context.append_loop_event","time":1737567891000,"event":{"type":"content.part","part":{"type":"text","text":"Done."}}}
{"type":"context.append_message","time":1737567891500,"message":{"role":"user","content":[{"type":"text","text":"Continue."}]}}
{"type":"config.update","time":1737567891750,"cwd":"/repo/path","modelAlias":"kimi-code/kimi-for-coding","thinkingLevel":"high"}
{"type":"usage.record","time":1737567892000,"model":"kimi-code/kimi-for-coding","usage":{"inputOther":100,"output":20,"inputCacheRead":50,"inputCacheCreation":0}}
```

Kimi Code also writes `~/.kimi-code/session_index.jsonl` entries shaped like `{ "sessionId", "sessionDir", "workDir" }`. The adapter uses both the persisted id and root-validated `sessionDir`/basename keys so project mapping survives if Kimi's stored id differs from the folder name, and falls back to `state.json` top-level `workDir`, then agent `homedir`, then `config.update.cwd`, when the index is missing. Current Kimi Code builds persist the project root as `workDir`; on those builds agent `homedir` points inside the session store, so it only remains a last-resort fallback for older layouts. Detail responses use the same project resolution. The adapter scans every `agents/<agent>/wire.jsonl`: `main` remains a primary session, while numbered or named agent dirs become `sub-agent` sessions. `config.update.modelAlias` is used as an early model/context signal before `usage.record` lines exist, and usage token fields accept both camelCase and snake_case spellings. `tool.result.result.isError` / `is_error` and exit fields are paired back to shell tool calls by `toolCallId` / `uuid` / related call-id aliases, so git events and tool-history rows can distinguish successful and failed pushes/commits. An exit code comes only from an exit field; a bare error flag is a failure with no exit code, and a result that carries only output leaves the outcome unknown (no `success`, never an invented exit 0 or 1; RG-2). Child rows use persisted `state.json` `agents.<agent>.parentAgentId` metadata for nested child-to-child lineage when that parent row is active, and otherwise fall back to the main Kimi session. If child wires are active while `main` is stale or absent, the parent stays visible with child-derived activity; parent detail lookups also fall back to the newest child wire when no `main` wire exists, so UI lineage is not orphaned.

### Grok — `~/.grok/sessions/<url-encoded-cwd>/<session-id>/`

```jsonc
// summary.json — fields the adapter reads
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

// updates.jsonl — ACP session update stream (one line per event)
{"timestamp":1783597308,"method":"session/update","params":{"sessionId":"019f46ac-...","update":{"sessionUpdate":"tool_call","toolCallId":"call-1","title":"run_terminal_command","rawInput":{"command":"ls"}},"_meta":{"totalTokens":12000}}}
{"timestamp":1783597309,"method":"session/update","params":{"update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"Done."}}}}

// chat_history.jsonl — raw model messages
{"type":"user","content":[{"type":"text","text":"Hello"}]}
{"type":"assistant","tool_calls":[{"id":"call-1","name":"run_terminal_command","arguments":"{\"command\":\"ls\"}"}],"model_id":"grok-4.5","reasoning_effort":"high"}
{"type":"tool_result","tool_call_id":"call-1","content":"..."}
```

The adapter discovers sessions under `~/.grok/sessions/`, uses `summary.json` for model/title/activity, prefers `updates.jsonl` for live tools and message chunks, and falls back to `chat_history.jsonl`. Session ids are prefixed `grok-`. `totalTokens` from ACP update metadata is mapped to `tokenUsage.contextWindow` when present (Grok does not yet expose a full input/output split on disk). Optional `~/.grok/active_sessions.json` is watched but not required for discovery. Grok's files name no parent for a run Hobotnica or T3 Code started, so its lead and title come from their state database (`readT3Lineage('grok', …)`).

### OpenCode — `~/.local/share/opencode/opencode.db` (SQLite)

```jsonc
// session row shape only — fields the adapter reads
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

// part.data examples
{"type":"tool","tool":"bash","state":{"status":"completed","input":{"command":"git commit -m init"},"metadata":{"exit":0}}}
{"type":"text","text":"Done.","time":{"start":1737567890123,"end":1737567891123}}
```

OpenCode opens its database in read-only mode through Node's built-in `node:sqlite`. It never mutates provider config files and does not issue writes, migrations, checkpoints, or vacuum commands against OpenCode's database. DeepSeek-backed sessions are represented as `provider: 'opencode'` with `model: 'deepseek/<model-id>'`, which lets the UI keep the source CLI distinct from the model family.

### OMP — `~/.omp/agent/sessions/<project>/<timestamp>_<uuid>.jsonl` (one line per record)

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

Session ids are prefixed `omp-`. Nested task agents live in a sibling directory named like the parent transcript, `<project>/<timestamp>_<uuid>/<agent-name>.jsonl`; the uuid suffix becomes `parentSessionId` and the file name the `agentName`. A tool call's `arguments.i` intent is a `dialogue` candidate; `todo` tool calls fold into `todos`. The adapter reads the first 32 and last 2,500 lines of each transcript (5,000 for details).

Topology discovery tracks at most 4,096 transcripts across 4,096 directories. It walks project directories first, then visits session trees in order of their `<timestamp>_` name, newest first; nested agent files rank with their parent session. When history exceeds the cap, the oldest sessions are dropped, never the live ones. Readdir order does not affect this.

OMP retains verified detail id-to-path mappings for every collected session across appends and active-window expiry, and revalidates the selected file on use. Cold lookup discovers only header identities, stopping at the match or at 512 header files / 2 MiB (4 KiB per file); hitting the bound returns the ordinary missing-detail shape, never unrelated historical tails. Filename-matching parents are verified first; other candidates are ordered newest-mtime-first using the shared topology's file stats. A genuinely cold topology populates missing metadata once (bounded by the 4,096-transcript cap), while subsequent discovery reuses metadata already observed by active passes or earlier lookups. Unknown ids are cached against the shared discovery generation. Listings are cached by directory identity/mtime; ordinary passes stat known active and exact dirty paths, with a 30-second full reconciliation for missed events, removals, rotation, and new nested directories. The watcher footprint remains unchanged. Signature-keyed reduced state is bounded to 512 entries / 32 MiB and contains timeless facts; dialogue freshness, active-window membership, and turn presentation are derived on every collection. Changed files retain the shared guarded-append / partial-UTF-8 tail handling and the same bounded token/detail windows. `/api/perf` reports reduced-cache, header-discovery, and cold-metadata diagnostics plus actual per-pass bytes read (including head reads), rather than head-read estimates on cache hits.

OMP transcript reads retry once when a concurrent append changes the file. Continued writes defer that transcript until the next pass without degrading the provider; uncertain detail reads retain the registry's stale cached detail.

### Antigravity — `~/.gemini/antigravity-cli/brain/<conversation-id>/.system_generated/logs/transcript.jsonl` (one JSON object per step)

```jsonc
// shape only — fields the adapter reads
{"step_index":0,"type":"USER_INPUT","status":"DONE","created_at":"2026-11-20T19:45:00Z","content":"<USER_REQUEST>\nShip the fix.\n</USER_REQUEST>"}
{"step_index":1,"type":"PLANNER_RESPONSE","status":"DONE","created_at":"2026-11-20T19:45:05Z","model":"gemini-4-carbon-high","input_tokens":12000,"cache_read_tokens":4000,"output_tokens":600,"thinking":"Inspecting the repo.","tool_calls":[{"name":"read_file","args":{"Path":"\"/repo/README.md\"","StartLine":"1","EndLine":"80"}}]}
{"step_index":2,"type":"GENERIC","status":"ERROR","created_at":"2026-11-20T19:45:09Z","content":"Command exited with code 1.\n\nCommand output:\nMissing script: lint"}
```

Compact `transcript.jsonl` serializes `tool_calls[].args` leaf values as JSON-quoted strings and the adapter unwraps them; `transcript_full.jsonl` is the fallback when `transcript.jsonl` is absent. `history.jsonl` carries `{ timestamp, workspace, conversationId, type, display }`; a `/rename` display opts into `annotations/<conversation-id>.pbtxt`, and `/exit` or `/quit` sets `sessionEndedAt`. `PLANNER_RESPONSE` supplies model, effort, tokens, thinking, and tool calls. Token usage sums the whole transcript, not the read window: the adapter adds only appended bytes, at most 8 MB per scan, and starts over when the file is replaced or cut. While a long file is still being read, the last complete total stands. The redacted parent/child fixtures are `scripts/adapters/fixtures/antigravity/carbon-parent.jsonl` and `neon-subagent.jsonl`.

### DeepSeek MCP — `~/.local/state/deepseek-cc-mcp/` (state directory)

```jsonc
// journal.jsonl — one job event per line
{"ts":1737567890000,"event":"started","job_id":"ds_fixture_00000001","session_id":"dsth_fixture_00000001","model":"deepseek-flash","effort":"high","cwd":"/repo/proj","label":"lane-a"}

// jobs/<job_id>/transcript.jsonl — one model call or finished tool call per record
{"t_ms":1000,"type":"model","turn":1,"finish":"tool_calls","prompt_tokens":600,"cache_hit":500,"output_tokens":30,"reasoning_tokens":10,"tools":["Read"],"cost_usd":0.005}
{"t_ms":1100,"type":"tool","name":"Read","args":"/repo/proj/src/fixture.js","ok":true,"result_chars":120,"ms":4}

// threads/<thread_id>.json — the rewritten conversation
{"version":1,"thread_id":"dsth_fixture_00000001","model":"deepseek-flash","effort":"max","cwd":"/repo/proj","messages":[{"role":"user","content":"Summarize the fixture."},{"role":"assistant","content":"","reasoning_content":"…","tool_calls":[{"id":"call_1","type":"function","function":{"name":"Read","arguments":"{\"file_path\":\"/repo/proj/src/fixture.js\"}"}}]}]}
```

`queued`, `started`, and `finished` journal records fold into threads; `finished` carries `status`, `duration_s`, `usage`, and `error_kind`. The latest job's transcript supplies tools, tokens, and the call in flight; `threads/<thread_id>.json` is read from its tail only for the last assistant message's `reasoning_content` or `content`, and `jobs/<job_id>/mission.txt` supplies a fallback prompt. The full state-directory fixture is `scripts/adapters/fixtures/deepseek/`.

### GLM MCP / ACP — `~/.local/state/glm-cc-mcp/` and `~/.local/state/glm-acp-agent/sessions/<sessionId>.json`

```jsonc
// MCP state — journal.jsonl, threads/<thread_id>.json, and the per-thread Claude Code transcript
{"ts":1737567890000,"event":"started","job_id":"glm_fixture_00000001","session_id":"glmth_fixture_00000001","model":"glm-5.3-flash","effort":"high","cwd":"/repo/proj","label":"lane-a"}
{"thread_id":"glmth_fixture_00000001","claude_session":"11111111-1111-4111-8111-111111111111","cwd":"/repo/proj","model":"glm-5.3","effort":"max"}
{"type":"user","sessionId":"11111111-1111-4111-8111-111111111111","cwd":"/repo/proj","timestamp":"2026-11-19T10:00:00Z","message":{"role":"user","content":"Read the README."}}
{"type":"assistant","sessionId":"11111111-1111-4111-8111-111111111111","cwd":"/repo/proj","timestamp":"2026-11-19T10:00:01Z","message":{"id":"msg_a1","role":"assistant","model":"glm-5.3-flash","content":[{"type":"tool_use","id":"call_read","name":"Read","input":{"file_path":"/repo/proj/README.md"}}],"stop_reason":"tool_use","usage":{"input_tokens":100,"cache_read_input_tokens":0,"cache_creation_input_tokens":0,"output_tokens":20}}}

// standalone ACP session JSON
{"sessionId":"aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee","title":"Review the fixture","model":"glm-5.4","thoughtLevel":"high","cwd":"/repo/proj","updatedAt":"2026-11-19T10:00:00Z","messages":[{"role":"user","content":"Review the fixture."},{"role":"assistant","content":"Done.","reasoning_content":"Checking.","tool_calls":[{"id":"call-1","function":{"name":"run_command","arguments":{"command":"git status"}}}]},{"role":"tool","tool_call_id":"call-1","content":"Exit code: 0\nclean"}]}
```

MCP state places each thread's Claude Code transcript at `threads/<thread_id>/home/projects/<encoded-cwd>/<claude_session>.jsonl`; the journal's `queued`/`started`/`finished`/`cancelled` records decide lifecycle, while the transcript supplies tools, dialogue, tokens, working set, results, and git events. Standalone ACP JSON files are scanned from `CLAUDEVILLE_GLM_ACP_SESSION_DIR` (default `~/.local/state/glm-acp-agent/sessions/`); files with only system messages (empty capability probes) are skipped, and `thoughtLevel` supplies `reasoningEffort`. The state-directory fixture is `scripts/adapters/fixtures/glm/`.
