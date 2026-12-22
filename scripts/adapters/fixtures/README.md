# Adapter transcript fixtures

These synthetic JSONL transcripts test parser contracts without reading real provider history. They contain no real prompts, credentials, usernames, repository paths, or provider identifiers.

| Provider | File | Purpose |
| --- | --- | --- |
| Claude and Codex MCP | `lineage/` | Busy, waiting, and idle PID files, a launch result, a matching rollout, and journal success and crash records. The lineage test supplies synthetic process ancestry. |
| Claude | `claude/all-records.jsonl` | Broad projection: tools/results, tokens/cost, branch/effort, todos, changes, duration, hooks, and bounded text. |
| Claude | `claude/minimal.jsonl` | Completed turn proving defaults and estimated cost without richer records. |
| Claude | `claude/models-5-5.jsonl` | Three completed turns preserve the raw Opus, Sonnet, and Haiku 5.5 IDs. The final Haiku turn has observed usage for the price estimate. |
| Claude | `claude/git-outcomes.jsonl` | Git calls with outcomes: an `is_error` hook rejection, a chained commit with `[branch sha]` output, a rejected push behind `|| true`, and a push from a subdirectory `cwd`. |
| Claude | `claude/shell-prefix.jsonl` | Bash calls behind `cd <dir> &&`, `cd <dir>;` and `git -C <dir>`; the summary must keep the command. |
| Claude | `claude/tool-results.jsonl` | Flagged results (`Exit code 1`, a codeless error, an `Edit` miss, an explicit success), plus an unflagged read, a background command, an async agent launch, an interrupted and a rejected call, and one pending call: only the four flagged outcomes publish. |
| Claude | `claude/agent-launch.jsonl` | Parent transcript with an `Agent` launch and declared child identity. |
| Claude | `claude/agent-child.jsonl` | Paired child transcript proving parent/subagent identity linkage. |
| Claude | `claude/teammate-child.jsonl` + `.meta.json` | Teammate transcript whose `<teammate-message>` prompt matches no launch, with the sibling meta file carrying name, team, colour and kind. |
| Claude | `claude/api-request-blob.jsonl` + `-child.jsonl` | Current transcript shape: `api-request`, `api-request-shape` and timestamp-less `api-request-blob` copies interleaved with a parent's `Agent` launch, a `SendMessage` and a closed turn, and a subagent child whose unflagged copies trail a pending `Bash`. Only `user`/`assistant` records are turns. |
| Claude | `claude/nested-parent.jsonl` + `nested-child.jsonl`, each with `.meta.json` | A lane launched by the main thread's `agent-1` and its helper launched by the lane (`toolUseId`, `parentAgentId`, `spawnDepth` 2): the helper's parent is the lane, its root the main session, and both launches match by id, never by prompt. |
| Claude | `claude/api-error.jsonl` | A turn that dies on Claude Code's synthetic API-error record (`isApiErrorMessage`, `error: 'server_error'`, `apiErrorStatus` 522, model `<synthetic>`): `awaiting_input` plus `apiError`, ERRORED in the client, the real model kept and no dialogue. |
| Claude | `claude/background-crew.jsonl` + `-child.jsonl` | A lead that closes its turn on an async `Agent`, a background build and a watch it stopped (`TaskStop`); a queued `<task-notification>` ends the build and a delivered one the agent. `backgroundPending` counts what is still out, the agent only while its own transcript is active. |
| Claude | `claude/repl-mode.jsonl` | A REPL/Poll turn with eight virtual inner calls (a failed `Bash` and a later success), repeated usage across wrapper calls, `cost-state`, a late meta notice, a scheduled wake, and a resumed turn: pins wrapper turn state, the retained inner tool, cost sourcing, and tied-burst result ordering. |
| Codex | `codex/cold-long-turn.jsonl` | A short first turn, then a second whose `task_started` lies past the 24-line head seed and more than 50 records before the end: a cold scan reads it working, with no duration (PV-10, RG-4). |
| Codex | `codex/async-question.jsonl` + `-answered.jsonl` | A `request_user_input_async` call answered `{accepted}` at once while the model works on past the tail window: `openQuestion` and WAITING_ON_USER; a `<send_user_message_question_reply` message clears it mid-turn (PV-6). |
| Codex | `codex/exec-question.jsonl` | The same async question from a headless run (`session_meta.source: 'exec'`, how MCP servers launch Codex): `headless`, and registry normalization drops the wait so it reads working, not WAITING_ON_USER. |
| Codex | `codex/abort-after-pending.jsonl` | Pending tools followed by `turn_aborted`; pending state must clear. |
| Codex | `codex/full-auto-pending.jsonl` | Old pending command under full-auto remains working, not permission-blocked. |
| Codex | `codex/item-completed.jsonl` | Ordered file changes and a failed argv command (`bash -lc` behind a `cd` hop) with duration, stderr, and exit status; every summary is the bare script. |
| Codex | `codex/long-running-turn.jsonl` | Old active turn with token events remains running rather than decaying idle. |
| Codex | `codex/turn-durations.jsonl` | A completed turn with `duration_ms`, an aborted turn (no duration of its own, RG-4), then a completed turn without one: the last completed turn's span is the duration. |
| Codex | `codex/turn-error.jsonl` | A clean turn, then one whose `task_complete` carries `error: { message, codex_error_info }`: `awaiting_input` plus `apiError`, and no final message. |
| Codex | `codex/final-message.jsonl` | A finished turn with a multi-line `last_agent_message`, then a running one: the detail keeps the finished turn's whole text, redacted, and offers `codex resume`. |
| Codex | `codex/tool-results.jsonl` | Command completions with exit 0, exit 1, an unknown exit, and one invocation that never completes. |
| Codex | `codex/rate-limits.jsonl` | Account quota on `token_count` with a private account and limit, a weekly window that moves from 99 % to 100 %, and a falling decimal-string credit balance one minute apart. |
| Codex | `codex/git-commit-push.jsonl` | Current rollout shape: `custom_tool_call` plus `item_completed` `CommandExecution` (command array, `file://` cwd) for a commit, a nothing-to-commit failure, a `push -u origin HEAD \| tail` and a `git -C` commit in a nested repository. |
| Codex | `codex/astra.jsonl` | Minimal rollout whose `session_meta` opens as `gpt-5.6-sol` while `turn_context` reports `gpt-6-astra` at `max`: pins the active model/effort and metadata-driven model transitions. |
| Codex | `codex/astra-6-3.jsonl` | Minimal `gpt-6.3-astra` rollout at effort `high`: pins the GPT-6.3 Astra model identity in `turn-state.test.mjs`. |
| Kimi Code | `kimi/tool-results.jsonl` | Wire loop events: a passing and a failing command result, plus a result carrying only output (no outcome). |
| OpenCode | `opencode/tool-results.jsonl` | Normalized tool parts with `metadata.exit` 0 and 1, plus a part with no exit at all. |
| OMP | `omp/tool-results-session-exit.jsonl` | Paired success, failure, and unknown results; an unpaired result and an unfinished call; explicit `session_exit`. |
| OMP | `omp/working-set.jsonl` | Redacted `read`/`write`/`edit` tool calls and an edit tool result: `workingSet` keeps only `arguments.path` and successful `perFileResults[].path`, strips read selectors, and drops pathless or non-file targets (newest first). |
| Antigravity | `antigravity/carbon-parent.jsonl` + `neon-subagent.jsonl` + `helium-minimal.jsonl` | Compact JSON-quoted tool args, `gemini-4-carbon-high` parent with `read_file`, `edit_file`, `run_command` commit and non-zero exit, `swarm` title, `invoke_subagent` launch and `send_message`, paired with a `gemini-4-neon-medium` child blocked on `ask_question`, plus a `gemini-helium-minimal` turn proving Helium model/minimal-effort/pricing/context parsing. |
| DeepSeek | `deepseek/` (a whole state directory: `journal.jsonl`, `jobs/<job_id>/`, `threads/<thread_id>.json`) | deepseek-cc-mcp state: a thread finished once and continued with a pending `Bash` (its label, usage and cost carried across jobs; the last assistant message found past quoted JSON inside a tool result), a `failed` job in a worktree (`apiError`, `cd` hop, workspace-relative paths), an unfinished job whose server is gone, an hour-old job, and a journal record with a forged id. `__T-<seconds>__` placeholders are offsets from now; threads are pretty-printed here and compacted when materialized. |
| GLM | `glm/` (a whole state directory: `journal.jsonl`, `jobs/<job_id>/`, `threads/<thread_id>.json` and each thread's Claude Code transcript under `threads/<thread_id>/home/projects/`) | glm-cc-mcp state: a thread finished once and continued with a pending `Bash` (its label carried across jobs; a message split over two records whose usage counts once), a `failed` job in a worktree (`apiError`, workspace-relative `workingSet`), an unfinished job whose server is gone, a `cancelled` job, an hour-old job, and a journal record with a forged id; the test plants a symlink where one thread's transcript belongs. `__T-<seconds>__` placeholders are ms offsets from now, `__ISO-<seconds>__` ISO timestamps, and `__PROJECT_SLUG__` / `__WORKTREE_SLUG__` in directory names Claude Code's project directory names. |

## Redaction rule

Author fixtures synthetic-first. If derived from provider output, replace every prompt/message, absolute path, account or session identifier, repository/remote, command output, secret, and token-like value. Preserve only required shape, ordering, types, and harmless numeric relationships. Use placeholders such as `__PROJECT__` and `__NOW__`; never commit a lightly edited real transcript.

## Consumers

`rg -l 'adapters/fixtures' scripts` identifies the direct consumers:

- `scripts/tests/claude-identity.test.mjs` uses Claude launch, child, teammate-with-meta, and minimal records.
- `scripts/tests/claude-projection.test.mjs` uses broad, minimal, `models-5-5`, and `api-request-blob` Claude records (it resolves the fixture root without spelling the full search string).
- `scripts/tests/turn-state.test.mjs` copies the Codex fixture directory (including the Astra rollouts) into a synthetic provider home and replays `claude/repl-mode.jsonl` for Claude REPL/Poll turn state.
- `scripts/tests/usage-quota.test.mjs` replays the Codex rate-limit fixture through the adapter and its account usage projection. It also reorders and extends the readings to cover cold seeding, staleness, and pairing across scans.
- `scripts/tests/integration/session-payload-contract.test.mjs` replays the broad Claude fixture through an isolated server.
- `scripts/tests/tool-results.test.mjs` materializes the Codex and Kimi Code result transcripts in a synthetic home, replays the OpenCode parts through `buildOpenCodeSession`, replays the Claude outcome fixture and `claude/repl-mode.jsonl`'s tied burst, and uses the broad Claude record as the no-flag, no-result control.
- `scripts/tests/harbor-ingest-adapters.test.mjs` materializes the Claude and Codex git fixtures over a temporary repository and checks outcomes, identity and per-segment status.
- `scripts/tests/shell-location-prefix.test.mjs` replays the Claude shell-prefix fixture and pins the stripped summary.
- `scripts/tests/living-isle-outcomes.test.mjs` replays the OMP outcomes/session-exit fixture, including explicit departure and resumed-session behavior.
- `scripts/tests/deepseek-adapter.test.mjs` materializes the DeepSeek state directory and checks sessions, normalization, detail, and watch paths.
- `scripts/tests/glm-adapter.test.mjs` materializes the GLM state directory and checks sessions, normalization, detail, and watch paths.
- `scripts/tests/antigravity-adapter.test.mjs` materializes the Antigravity parent/child fixtures and checks model/effort resolution, token totals, workingSet, gitEvents, tool results, question waits, and subagent lineage.
- `scripts/smoke/boot-contract.mjs` materializes the lineage Claude lead transcript as a quiet registry-backed main session and checks the server boot contract and WebSocket updates.
- `scripts/tests/claude-scan-races.test.mjs` replays `claude/repl-mode.jsonl` for async append races, guarded-appending rewrites, and provisional turn reads.
- `scripts/tests/session-lineage.test.mjs` materializes the `lineage/` Claude PID files, transcript, Codex rollout, and Codex MCP journal/events to check registry presence, lineage, delegation, and process waits.
- `scripts/tests/working-set.test.mjs` replays `omp/working-set.jsonl` to pin OMP working-set normalization, filtering, and caps.

`npm run check:adapter-fixtures` is a broad executable adapter contract. It creates synthetic Claude, Codex, Kimi, OpenCode, and OMP state and checks normalization, detail dispatch, discovery, fixture-backed turn states, and OMP outcomes/session ends. Unit fixtures are narrower named `node:test` cases run by `npm run test:unit`; the integration consumer runs only under `npm run test:integration`.
