# Local Server API

The server is hardcoded to port `4000` and the IPv4 loopback interface. Requests with a non-local `Host` or a cross-origin browser `Origin` are rejected; origin-less local CLI requests remain supported.

| Endpoint | Description |
| --- | --- |
| `GET /api/sessions` | Live sessions and retained observations from available providers, with a shared git-event table and scan state. `force=1`, `force=true`, or `force=yes` bypasses the session-list cache only with `X-ClaudeVille-Request: 1`. Without that header, the normal cache policy applies. |
| `GET /api/session-detail?sessionId=&project=&provider=` | Tool history, recent messages, and token usage where available. |
| `POST /api/session-details` | Batch detail fetch. Body: `{ "items": [{ "key", "sessionId", "project", "provider" }] }`; max 256 KiB, first 100 items, invalid providers skipped; `count` is the number of returned detail payloads. |
| `POST /api/ingest/hook` | Opt-in lifecycle events from local CLI hooks (loopback, in memory, expiring). Set `CLAUDEVILLE_INGEST_TOKEN` to require a matching `X-ClaudeVille-Ingest-Token` header. Hook stanzas: [docs/troubleshooting.md](troubleshooting.md#permission-prompts-are-inferred-or-arrive-late). |
| `POST /api/ingest/hobotnica` | Instance-scoped `hobotnica-telemetry.v1` snapshot/delta/heartbeat push frames from Hobotnica (loopback, fail-closed `0600` token file auth via `Authorization: Bearer` or `X-Hobotnica-Bridge-Token`). Returns `{ ok: true, claudevilleBootId, wsClients }`. |
| `POST /api/focus` | Focus an agent in open ClaudeVille tabs (loopback, fail-closed `0600` bridge token auth). Body carries `sessionId`, `nativeSessionId`, `threadId`, or `subagentId`, with optional `mode: "follow"` for in-app selection and smooth camera follow. |
| `GET /api/portrait` | Render a 32×32 or 64×64 PNG. Optional `mood` accepts `working`, `reviewing`, `blocked`, `paused`, or `done`. Other values use the default portrait. |
| `GET /api/teams` | Claude Code team metadata from `~/.claude/teams/`. |
| `GET /api/tasks` | Claude Code task groups from `~/.claude/tasks/`. Diagnostic; the UI does not fetch it. |
| `GET /api/providers` | Detected providers, home directories, and per-provider health. |
| `GET /api/usage` | Claude subscription, activity and quota, plus optional Codex, GLM (z.AI), and Antigravity account limits ([fields](#usage-and-quota)). |
| `GET /api/weather` | Optional hourly forecast for the server’s timezone city ([request and response](#village-weather)). |
| `GET /api/perf` | Runtime counters: watchers, caches, adapter scan cost, event loop, memory. `eventLoop.processUtilization` (a `process.cpuUsage()` delta) is the honest idle measure; `eventLoop.utilization` over-reports while a sampling profiler such as `--cpu-prof` is attached. |
| `GET /api/changelog` | Raw `CHANGELOG.md` text for the in-app changelog modal. Supports gzip. |
| `ws://localhost:4000/ws` | Same-origin snapshot, delta updates, and ping/pong heartbeats. |

Claude sessions on `/api/sessions` expose `script` while `pendingTool` is a REPL or Poll wrapper. It contains `tool`, a sanitized `description` of up to 120 characters (or null), and `since` in epoch ms. Poll uses the latest REPL description from the same turn. Otherwise `script` is null. `lastTool` and `lastToolInput` retain the newest inner call. In `lastResults`, failures take priority within a tied burst.

A Linux Claude main can report `signalSource: 'registry'` and `signalCertainty: 'observed'`. A registry-confirmed busy or waiting main stays listed with `resident: false` even after its transcript falls outside the activity window. A recognized wait supplies `approval`, `plan_review`, or `question` in `waitReason`. A pending hook for the same call can supply `pendingTool` and redacted `promptDetail`. It also mirrors a real pending call into `lastTool` and `lastToolInput`. An observed process exit sets `sessionEndedAt`, which survives removal of the PID file for the active window. A resumed process or newer transcript turn supersedes that exit.

Codex, GLM and DeepSeek fleet threads carry `subagentKind: 'mcp'`, their recorded job label in `agentName`, and `parentSessionId` when launch evidence identifies a lead. For GLM and DeepSeek, both detail endpoints return `jobs`, newest first, capped at three. Each row has `kind` (ask or continue), `model`, `effort`, `startedAt`, `endedAt`, `status` and `durationMs`. Times are epoch milliseconds and missing fields are null. Duration covers only the recorded job.

Claude's `turnStartedAt`, `model`, `reasoningEffort`, and `tokenUsage.contextWindow` survive virtual tool bursts. `cost.source` is `estimate` before a provider total, `provider` at that total, and `mixed` when `cost.usd` and `estimatedCost` both include the provider total plus estimated usage after resume. One-hour cache writes cost twice the model's input rate.

Git identity on `/api/sessions` (all fields optional; a client keys a repository on `repoRoot || project`, so older servers still work):

- Sessions inside a repository carry `repoRoot` (its main worktree path, shared by every linked worktree and subdirectory) and `worktree: { name, path, isMain }`.
- Every git event carries `repoRoot`, `checkout`, `worktree` and `cwd` (where the command actually ran, after `cd` or `git -C`). Commits add `sha`, `branch` (frozen when first observed) or `detached`, `author`, `coAuthors` and `attribution` (`observed`: the session ran it; `scanned`: a repository scan found it). Pushes add `refs: [{ src, dst, status, sha? }]`, `status`, `reason` (first stderr line, at most 200 characters), `tag`/`tagsOnly`, `deleted`, `synthetic` (`transition` or `inferred`) and `landedShas`, the shas the server verified a remote-tracking ref now contains.
- `type: 'rewritten'` events (`oldShas`, optional `replacements: [{ oldSha, newSha }]`) report commits that left a branch without reaching a remote: an amend, a rebase or a reset.

The adapter contract has the extraction rules: [git event extraction](../claudeville/adapters/README.md#git-event-extraction).

## Usage and quota

`GET /api/usage` returns the same object that rides on every WebSocket `init` and `update` as `usage`. Clients feature-detect the newer fields, which older servers omit.

- `provider: 'claude'`, `account: { subscriptionType, rateLimitTier }` and `activity: { today, thisWeek }`, each `{ messages, sessions }` from `~/.claude/history.jsonl`.
- `quota`: the Claude windows as 0–1 ratios, `fiveHour` and `sevenDay`, with `fiveHourResetsAt` and `sevenDayResetsAt` in epoch ms. When `five_hour` lacks a usable ratio, a single unscoped `session` entry in `limits[]` can supply the ratio and reset time regardless of its `is_active` flag. The fallback sets `fiveHourSource` to `'limits'`. Both windows and reset times are null while `quotaAvailable` is false, including before the first good check, after the 30-minute freshness limit, or after a 401.
- `quota.highestActiveLimit` holds the active Claude limit with the highest reported percentage as `{ kind, scope, severity, usedPercent, resetsAt }`. `scope` is null or `{ model }`, `usedPercent` is the reported percentage, and `resetsAt` is epoch ms or null. The field appears only with a usable active limit in the fresh account snapshot. It is account telemetry and is absent from session payloads.
- `quotaError`: `{ status, at }` while the last quota check failed with 401 (the stored token expired; running `claude` refreshes it) or 429 (the check is throttled and backs off), where `at` is when the failure began. Otherwise null.
- `codex`: the Codex account's quota from the newest `token_count.rate_limits` in its rollouts, or null when none was observed. It is `{ usedPercent, windowMinutes, resetsAt, credits: { balance, hasCredits, unlimited }, limitReached, observedAt }`:
  - `usedPercent` (0–100) and `resetsAt` (epoch ms) describe the binding window, the highest among windows that have not reset. Once its `resetsAt` passes, both are null: unknown, never 0 %.
  - `limitReached` is true at `usedPercent >= 100`, or whenever Codex reports `rate_limit_reached_type`. It drives account surfaces only (the Runic Tide-Terrace's lavender wax seal in the World and the Dashboard quota rail) and never a session's status.
  - `observedAt` is the record's own time, so it can be hours old when no Codex session is live.
  - `creditChange`, when present, is `{ delta, intervalMs, ageMs }`. `delta` is the newer finite balance minus the older one for the same private account and limit, calculated at the source decimal precision. A positive value is a balance rise, a negative value is a fall, and zero means the two readings agreed. `intervalMs` is the time between readings. `ageMs` is the age of `observedAt` when the payload was built, rounded down to whole minutes. Clients can use `observedAt` for a live age. Both readings must be within the last 30 minutes. The change measures the account balance only. Account and limit identifiers stay private.
- `glm`: optional GLM / z.AI Coding Plan account limits, or `null` when unconfigured/unavailable (zero network requests when no key is configured). When present, it is `{ plan, weekly, fiveHour, observedAt, error }`:
  - Credentials come strictly in-memory from `GLM_MCP_API_KEY`, `ZAI_API_KEY`, `Z_AI_API_KEY`, or `~/.config/glm-acp-agent/credentials.json` (`z_ai_api_key` / `apiKey` / `api_key` / `key`) and are never logged or exposed.
  - Upstream queries hit only allowlisted HTTPS hosts (`api.z.ai`, `open.bigmodel.cn`, `dev.bigmodel.cn`) at `/api/monitor/usage/quota/limit` with a 5-minute TTL, 256 KiB cap, 5 s timeout, and SV-7 401/403/429 handling (`error` is `{ status, at }` or `null`).
  - `weekly` and `fiveHour` prefer `CREDIT_LIMIT` (falling back to `TOKENS_LIMIT`) and normalize to `{ usedPercent, used, limit, remaining, resetsAt }` (`usedPercent` clamped to 0–100, `resetsAt` ISO string or `null`). Any window whose `resetsAt` has already passed is `null` (unknown, never `0%`).
- `antigravity`: optional Antigravity account limits, or `null` when neither source is available. When present, it is `{ source, geminiWeekly, geminiFiveHour, sharedWeekly, sharedFiveHour, observedAt, error }`:
  - Primary (`source: 't3-cache'`): zero-network read-only parse of `~/.t3/caches/antigravity.json` (respecting `CLAUDEVILLE_T3_DIR`), stat-cached by `mtimeMs` + `size` with a 30-second poll throttle that pushes WebSocket overlay updates when the cache refreshes.
  - Optional standalone fallback (`source: 'oauth-api'`): only when the T3 cache is absent or stale (> 6 hours), reads `~/.gemini/antigravity-cli/antigravity-oauth-token` (or T3 Antigravity provider token) and queries allowlisted Google Cloud Code hosts (`daily-cloudcode-pa.googleapis.com`, `cloudcode-pa.googleapis.com`) ONLY when `access_token` is present and `expiry` is strictly more than 60 seconds in the future. Never attempts OAuth refresh.
  - Each window (`geminiWeekly`, `geminiFiveHour`, `sharedWeekly`, `sharedFiveHour`) is `{ usedPercent, resetsAt, windowMinutes, label }` or `null`. Windows whose `resetsAt` is already in the past are `null` (unknown, never `0%`).

The Chronicle's spend ledger lives in the browser's IndexedDB. The panel reads the selected local date's `usageLedger:YYYY-MM-DD` record on demand and uses the displayed snapshot in Markdown and CSV. Historical rows contain observed new tokens, cache reads, recorded cost and the largest project by new tokens, with a provider fallback when no project is attributed. The coverage start is included when known (epoch ms in CSV). The record covers activity ClaudeVille observed while open in that browser. Recorded cost can mix provider-reported values and API estimates. Per-model totals are unavailable for past days. A missing date, a recorded zero, and a ledger read error each have distinct output. The timeline remains available when its read succeeds.

## Village weather

`GET /api/weather` requires `X-ClaudeVille-Weather: real-sky` to opt in. An ordinary GET returns `{ fetchedAt: null, hourly: null, refreshAt: null }` without contacting the provider. Coordinates come from the server’s timezone city table. The route ignores query parameters.

Opted-in responses are `{ fetchedAt, hourly, refreshAt }` with `Cache-Control: no-store`. The timestamps are epoch milliseconds. `refreshAt` is the earliest next upstream attempt. `hourly` contains parallel arrays for `time` (epoch seconds in UTC), `weather_code`, `cloud_cover` (%), `precipitation` (mm), `snowfall` (cm), `wind_speed_10m` (km/h), `wind_direction_10m` (degrees from north), and `visibility` (m). A null `hourly` means the forecast is unavailable or expired. `fetchedAt` retains the last successful fetch time for the timezone if the forecast expires.

The same request includes optional `hourly.temperature_2m` for cold breath. It contains 120 hourly air temperatures at two metres in °C. Each entry is a finite number from −90 through 60 or `null`. A missing or malformed temperature series yields `temperature_2m: null` while the other weather fields remain usable. Breath starts at or below 0 °C and stops at or above 1 °C. For an unknown hour, expired forecast, or modelled sky, frost or nighttime/dawn snow determines breath.

The village adapts forecast data from [Open-Meteo](https://open-meteo.com/) under [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/). The keyless endpoint is for [non-commercial use](https://open-meteo.com/en/terms).

## Chronicle Illuminator (opt-in local BYOK)

The Chronicle Illuminator is **offline by default** and makes zero outbound network requests unless explicitly configured with `CLAUDEVILLE_GEMINI_API_KEY` or a local `0600` key file (`~/.claudeville/illuminator-key.json`, configurable via `CLAUDEVILLE_ILLUMINATOR_DIR`; ambient `GEMINI_API_KEY` is intentionally ignored). All six routes enforce the standard loopback `Host`/`Origin` guard and strict `GET`/`POST` method checks (`405` on wrong method):

- `GET /api/illuminator/status` — returns `{ configured, keySource, model, plateCount, busy }` with `Cache-Control: no-store`. Never returns the API key.
- `POST /api/illuminator/config` — accepts `{ apiKey }` (saved atomically with `flag: 'wx'` and mode `0600` inside a `0700` directory) or `{ clear: true }` (deletes the local key file), returning the updated status.
- `POST /api/illuminator/generate` — validates a scene object in either `symbolic` (strict zero-PII: `dateKey`, `style`, `season`, `sky`, `arc`, bounded integer `counts`, and up to 4 verified official sprite IDs in `cast`) or `personalized` mode (adds bounded, secret/path-scrubbed `projects`, `highlights`, `milestones`, `villagers`, `peakPeriod`, and optional `dayNote`; unknown keys, file paths, or raw code return `400`), compiles the art-direction prompt server-side via `ChronicleStoryCompiler.js`, attaches only local character portrait and landmark PNGs, and sends a single opt-in `POST` to `https://generativelanguage.googleapis.com/v1beta/models/<model>:generateContent` (`CLAUDEVILLE_ILLUMINATOR_MODEL`, default `gemini-nano-banana-3`) with `x-goog-api-key` header, `redirect: 'error'`, 45 s timeout, response byte cap, magic-byte validation, and max-1 concurrency (`429` if busy). Saves the finished image and sanitized metadata under `~/.claudeville/plates/`.
- `GET /api/illuminator/plates` — lists cached plate metadata newest-first (optional `?dateKey=YYYY-MM-DD`), including `ext` and `mimeType`.
- `GET /api/illuminator/plate?id=<id>` — streams a validated plate image (`SAFE_PLATE_ID_RE` + realpath containment) with `X-Content-Type-Options: nosniff`.
- `POST /api/illuminator/delete` — accepts `{ id }` (`SAFE_PLATE_ID_RE`) and removes the cached image and metadata file.

## WebSocket messages

`/ws` sends JSON text frames. A full frame, `init` (on connect and on resync) or `update`, carries `sessions`, the git-event tables, `collisions`, `teams`, `usage`, `seq`, `scanning`, `staleAt` and `timestamp`. A client that sent `{ type: 'hello', deltas: true, deltaVersion: 2 }` also receives `update-delta` patches between full frames ([framing and sequencing](design-decisions.md#hand-written-websocket-framing)).

Each session's `gitEvents` array holds short aliases for keys in `gitEventsById`. The table stores compact positional rows. Each row starts with presence masks for the sorted `gitEventFields`, followed by the values for its present fields. `gitEventStringTables` maps selected field indexes to dictionaries for repeated strings. This encoding also appears in `GET /api/sessions`. The client decoder also accepts keyed event objects as table rows.

A v2 delta can edit individual git-event entries or replace a whole git-event table with a single patch operation. The server uses a table replacement when the individual edits would exceed the 500-operation budget or use more UTF-8 bytes than the replacement. It sends a full update if the patch exceeds the operation limit or is at least as large as the full state in UTF-8 bytes.

If the socket backs up during broadcasts, it receives a full update at the current sequence when it drains. A provisional `init` is followed by a full frame with `scanning: false` and `staleAt: null` when scanning completes, even if the sessions are unchanged.

The top bar shows `STALE` after more than 30 seconds of an unfinished scan, a gap in successful polls or silence on a socket that missed a heartbeat. A scan ages from `staleAt` even while pongs arrive. A closed socket shows `RECONNECTING` immediately. The grace period leaves polling, heartbeats and retries unchanged.

- `server: { version, bootId }` rides on every full frame, never on a delta. It holds the `package.json` version and a random id minted at boot. `WebSocketClient` remembers the first identity it sees and emits `ws:server-changed` `{ from, to, versionChanged }` once per new identity, so a long-lived tab can offer a reload after a restart (`versionChanged: false`) or an upgrade.
- `{ type: 'resync' }` asks for a fresh baseline, answered by an `init`. Within 5 s of the last fresh collect, the canonical snapshot answers instead (no new collection, sequence advance, or peer frames), so a resync burst costs one collect; the client's 10 s watchdog retry always lands outside that window. If the fresh collection fails, the retained baseline comes back as an `init` with `scanning: true`; before any baseline exists, the reply is `{ type: 'snapshot-error', code: 'snapshot-unavailable' }`. The client re-sends an unanswered resync after 10 s and drops the socket for a reconnect after a second miss.
- `{ type: 'ping' }` is answered with `{ type: 'pong', timestamp }`, and `WebSocketClient` sends one every 20 s. A quiet, healthy village receives no broadcasts (unchanged payloads are skipped), so liveness keys on the last message of any kind, never on snapshot age. No message within 10 s of a ping sets `stale: true` and `lastErrorCode: 'link-silent'` on `ws:state` (which also carries `lastMessageAt`), and a second unanswered ping drops the socket for a reconnect. The server's own 30-second heartbeat (protocol ping frames) closes a client silent for 90 s, except on the first tick after the server process itself was paused.
- `{ type: 'focus', sessionId, timestamp }` is pushed by the server in response to `POST /api/focus`. The client selects and frames that agent, queuing the command for up to 5 s if the agent has yet to arrive. With `mode: "follow"`, the frame carries the mode and the client uses its in-app camera follow.
- `{ type: 'focus-external', threadId, subagentId?, childThreadId? }` relays from the browser to Hobotnica's fixed loopback `http://127.0.0.1:${CLAUDEVILLE_HOBOTNICA_PORT || 3873}/api/cockpit/focus` with `Authorization: Bearer <token>` read from the `0600` bridge token file, replying `{ type: 'focus-external-result', ok, statusCode?, reason? }`.

The server does not enable CORS and rejects `OPTIONS` requests. Missing or invalid routes receive JSON error responses. Static routes serve only the client: `/` and `/m` (the shell), its manifests and icons, and `src/`, `css/`, `assets/` and `vendor/`. Server source and agent docs under `claudeville/` return 404.

With `npm run dev` running, inspect provider detection and session discovery:

```bash
curl http://localhost:4000/api/providers
curl http://localhost:4000/api/sessions
curl -H 'X-ClaudeVille-Request: 1' 'http://localhost:4000/api/sessions?force=1'
```

These responses can contain private paths and session content; redact them before sharing.

For server ownership and lifecycle, see [the runtime guide](../claudeville/CLAUDE.md). For provider payloads and parsing, see [the adapter contract](../claudeville/adapters/README.md).
