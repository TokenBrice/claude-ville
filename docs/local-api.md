# Local Server API

The server is hardcoded to port `4000` and the IPv4 loopback interface. Requests with a non-local `Host` or a cross-origin browser `Origin` are rejected; origin-less local CLI requests remain supported.

| Endpoint | Description |
| --- | --- |
| `GET /api/sessions` | Live sessions and retained observations from available providers, with a shared git-event table and scan state. `force=1`, `force=true`, or `force=yes` bypasses the session-list cache only with `X-ClaudeVille-Request: 1`. Without that header, the normal cache policy applies. |
| `GET /api/session-detail?sessionId=&project=&provider=` | Tool history, recent messages, token usage, [`finalMessage` and `resumeCommand`](#session-detail-fields) where available. |
| `POST /api/session-details` | Batch detail fetch. Body: `{ "items": [{ "key", "sessionId", "project", "provider" }] }`; max 256 KiB, first 100 items, invalid providers skipped; `count` is the number of returned detail payloads. |
| `POST /api/ingest/hook` | Opt-in lifecycle events from local CLI hooks (loopback, in memory, expiring). Set `CLAUDEVILLE_INGEST_TOKEN` to require a matching `X-ClaudeVille-Ingest-Token` header. Hook stanzas: [docs/troubleshooting.md](troubleshooting.md#permission-prompts-are-inferred-or-arrive-late). |
| `POST /api/ingest/hobotnica` | Authenticated [Hobotnica telemetry](#hobotnica-bridge) for one instance and boot. |
| `POST /api/focus` | Send a [focus request](#hobotnica-bridge) to open ClaudeVille tabs using the bridge token. |
| `GET /api/portrait` or `HEAD /api/portrait` | Render a PNG with `size=32` or `size=64`. Supply identity hints (`agentId`, `sessionId`, `nativeSessionId`, `threadId`, `subagentId`) or appearance hints (`model`, `provider`, `effort`, `teamName`, `agentColor`, `chiefOfStaffScope` / `cosScope`). For a Project Chief of Staff, `project` (or `repoRoot`) selects the repository portrait by path or name, up to 512 characters. Optional `mood` accepts `working`, `reviewing`, `blocked`, `paused` or `done`. |
| `GET /api/portrait/status` or `HEAD /api/portrait/status` | Uncached renderer status. GET returns `{ ok, portraitApi, assetVersion, spriteCount, claudevilleBootId }`. |
| `GET /api/teams` | Claude Code team metadata from `~/.claude/teams/`. |
| `GET /api/tasks` | Claude Code task groups from `~/.claude/tasks/`. Diagnostic; the UI does not fetch it. |
| `GET /api/providers` | Detected providers, home directories, and per-provider health. |
| `GET /api/usage` | Claude subscription, activity and quota, plus optional Codex, GLM (z.AI), and Antigravity account limits ([fields](#usage-and-quota)). |
| `GET /api/spend` | One day's observed spend by provider, project and job, today without `date=YYYY-MM-DD` ([fields](#daily-spend)). |
| `GET /api/weather` | Optional hourly forecast for the server’s timezone city ([request and response](#village-weather)). |
| `GET /api/perf` | [Runtime diagnostics](#runtime-diagnostics) for watchers, scans, broadcasts, memory and the event loop. |
| `/api/illuminator/*` | [Six Illuminated Chronicle routes](#chronicle-illuminator-opt-in-local-byok) for configuration, generation and local plates. |
| `GET /api/changelog` | Raw `CHANGELOG.md` text for the in-app changelog modal. Supports gzip. |
| `ws://localhost:4000/ws` | Same-origin snapshot, delta updates, and ping/pong heartbeats. |

Claude sessions on `/api/sessions` expose `script` while `pendingTool` is a REPL or Poll wrapper. It contains `tool`, a sanitized `description` of up to 120 characters (or null), and `since` in epoch ms. Poll uses the latest REPL description from the same turn. Otherwise `script` is null. `lastTool` and `lastToolInput` retain the newest inner call. In `lastResults`, failures take priority within a tied burst.

A Linux Claude main can report `signalSource: 'registry'` and `signalCertainty: 'observed'`. A registry-confirmed busy or waiting main stays listed with `resident: false` even after its transcript falls outside the activity window. A recognized wait supplies `approval`, `plan_review`, or `question` in `waitReason`. A pending hook for the same call can supply `pendingTool` and redacted `promptDetail`. It also mirrors a real pending call into `lastTool` and `lastToolInput`. An observed process exit sets `sessionEndedAt`, which survives removal of the PID file for the active window. A resumed process or newer transcript turn supersedes that exit.

Codex, GLM and DeepSeek fleet threads carry `subagentKind: 'mcp'`, their recorded job label in `agentName`, and `parentSessionId` when launch evidence identifies a lead. For GLM and DeepSeek, both detail endpoints return `jobs`, newest first, capped at three. Each row has `kind` (ask or continue), `model`, `effort`, `startedAt`, `endedAt`, `status` and `durationMs`. Times are epoch milliseconds and missing fields are null. Duration covers only the recorded job.

Claude's `turnStartedAt`, `model`, `reasoningEffort`, and `tokenUsage.contextWindow` survive virtual tool bursts. `cost.source` is `estimate` before a provider total, `provider` at that total, and `mixed` when `cost.usd` and `estimatedCost` both include the provider total plus estimated usage after resume. `cost.includesSubagents: true` marks a provider total that already covers the subagents listed as their own sessions, so do not add their cost to it; the key is absent otherwise. `cost.availability: 'partial'` replaces it when that total misses spend the transcripts show. A Claude lead's `crewCost` (`{ usd, agents, availability }`) is what its subagents cost, those that left the list included. Add it to `cost.usd` only when `cost.includesSubagents` is absent and `cost.availability` is not `partial`: a partial total already holds an unknown part of it. One-hour cache writes cost twice the model's input rate.

Git identity on `/api/sessions` (all fields optional; a client keys a repository on `repoRoot || project`, so older servers still work):

- Sessions inside a repository carry `repoRoot` (its main worktree path, shared by every linked worktree and subdirectory) and `worktree: { name, path, isMain }`.
- Every git event carries `repoRoot`, `checkout`, `worktree` and `cwd` (where the command actually ran, after `cd` or `git -C`). Commits add `sha`, `branch` (frozen when first observed) or `detached`, `author`, `coAuthors` and `attribution` (`observed`: the session ran it; `scanned`: a repository scan found it). Pushes add `refs: [{ src, dst, status, sha? }]`, `status`, `reason` (first stderr line, at most 200 characters), `tag`/`tagsOnly`, `deleted`, `synthetic` (`transition` or `inferred`) and `landedShas`, the shas the server verified a remote-tracking ref now contains.
- `type: 'rewritten'` events (`oldShas`, optional `replacements: [{ oldSha, newSha }]`) report commits that left a branch without reaching a remote: an amend, a rebase or a reset.

The adapter contract has the extraction rules: [git event extraction](../claudeville/adapters/README.md#git-event-extraction).

## Session detail fields

Both detail endpoints also return two fields that `/api/sessions` does not carry. Each is null when unavailable.

- `finalMessage: { text, truncated }` is the model's last message of the last closed turn, with line breaks and Markdown kept. Secrets are redacted, home and project paths are shortened, and the text is cut at 12,000 characters (`truncated: true`). A newer running turn does not clear it. Claude, Codex, Antigravity, Grok, DeepSeek and GLM fleet threads supply it.
- `resumeCommand` is a shell-safe line that reopens the session in its own CLI, such as `cd '/repo' && claude --resume <id>`. Claude, Codex, Antigravity, Grok, OpenCode and OMP supply it. It is null for subagents, headless runs, and T3 Code or Hobotnica delegates.

## Hobotnica bridge

There is no `/api/hobotnica/*` namespace. Both POSTs below require `Authorization: Bearer <token>` or `X-Hobotnica-Bridge-Token`. The default file is `~/.local/share/hobotnica/userdata/secrets/claudeville-bridge-token`. `HOBOTNICA_HOME` replaces the Hobotnica root and `CLAUDEVILLE_HOBOTNICA_TOKEN_FILE` overrides the whole path. Use an owner-only `0600` file (1–4,096 bytes). A symlink at the file or its immediate parent, a missing or blank token, or on POSIX a different owner or group/world permissions fail authentication (`401`). Invalid JSON or envelopes return `400`. Bodies over 256 KiB return `413`.

`POST /api/ingest/hobotnica` takes `protocol: "hobotnica-telemetry.v1"`, `instanceId`, `bootId` and `type`. A new boot resets that instance. Optional `seq` is a nonnegative safe integer. Numbered frames advance in order, except that distinct parts of a pending snapshot share a sequence. Unnumbered frames use arrival order.

| `type` | Effect |
| --- | --- |
| `snapshot` | Replace the instance roster with `agents[]`. To split a snapshot, use a common `snapshotId`, `seq` and `totalChunks` (1–32) with zero-based `chunkIndex`. The roster commits in index order once every part arrives. |
| `delta` | Supply `removes[]`, `upserts[]` or both. Discard pending snapshots, then remove keys or aliases before applying upserts. |
| `heartbeat` | Refresh instance liveness without replacing the roster. |
| `clear` | Clear this instance's entries, details, pending chunks and removal history. |

An `agents[]` or `upserts[]` row may carry `chiefOfStaffScope: "project" | "global"` (alias `cosScope`) when its thread is a Hobotnica Chief of Staff. Case and surrounding spaces are ignored, and any other value counts as absent. `GET /api/sessions` and the WebSocket frames repeat it as the session's `chiefOfStaffScope`, or `null`, and as `hobotnica.chiefOfStaffScope` when set. A row without the field keeps the scope that Hobotnica's `statev2.sqlite` records for the thread, which also covers the time before the first frame. To clear a scope, clear it on the thread. A push-only session has no such record, so omitting the field clears it.

Success returns `200` with `{ ok: true, claudevilleBootId, wsClients, portraitApi, assetVersion }`. This acknowledges receipt even for incomplete snapshots, duplicate parts, old sequences and retired boots. The registry holds up to eight instances and 2048 entries per instance. Fresh push data overlays matching disk sessions. Unmatched Claude, Codex and Antigravity entries wait for disk discovery, while z.AI and DeepSeek can supply push-only sessions. After 30 seconds without a fresh frame, disk rows lose the overlay and push-only rows carry `signalStale: true`. At 60 seconds the instance drops.

`POST /api/focus` takes at least one of `sessionId`, `nativeSessionId`, `threadId` or `subagentId` (up to 256 characters each), optional `provider` (up to 64) and optional `mode: "follow"`. The server resolves a canonical ID or falls back to the first supplied ID in that order. The `200` response is `{ ok: true, focused, sessionId, clients }`. `focused` means at least one tab was connected. For delivery in the opposite direction, see `focus-external` under [WebSocket messages](#websocket-messages).

## Runtime diagnostics

On `GET /api/perf`, compare `runtime.eventLoop.processUtilization` (process CPU delta) with `runtime.eventLoop.utilization`, which a sampling profiler can inflate. `runtime.eventLoop.delayMs` includes p50, p95 and p99. `skippedWrites` counts writes skipped under socket pressure. `dirty.coalesced` counts merged dirty marks. `peers` reports safe health entries (`id`, `label`, `state`, `transport`, `sessions`, `lastSuccessAt`, `rttMs`, `errorCode`) for any configured remote peers. Inspect `lastBroadcast` and `recentBroadcasts` (up to 25) for `reason`, `elapsed`, `stages`, `sessions`, `clients`, `mode`, `deltaOps` and `ts`. A delta-capable broadcast can still send full frames to legacy tabs.

## Remote peers

Peer sync is opt-in (zero network traffic when unconfigured). Configure up to 8 loopback peers in `~/.claudeville/peers.json` (`CLAUDEVILLE_PEERS_FILE` overrides the path; `CLAUDEVILLE_PEERS` overrides with JSON, comma-separated `id[:label]=http://127.0.0.1:port[|remotePort]`, or an empty/`off`/`none` value to disable):

```json
{
  "peers": [
    { "id": "mac", "label": "Mac", "url": "http://127.0.0.1:4001", "remotePort": 4000 }
  ]
}
```

- **Loopback-only transport:** Only `http://127.0.0.1:<port>` and `http://localhost:<port>` URLs (with no credentials, path, query, or fragment) are accepted. Reach remote machines through an external SSH local port forward (e.g., `ssh -N -L 127.0.0.1:4001:127.0.0.1:4000 <host>`); the peer client sends `Host: 127.0.0.1:<remotePort>` and `Origin: http://127.0.0.1:<remotePort>` so the remote server's local-host guard accepts the tunneled requests without changing its bind address.
- **Active vs. idle cadence:** While a browser tab is connected, the peer client connects to the peer's `/ws` endpoint (falling back to 2 s HTTP polling of `/api/sessions` and 10 s `/api/teams` if `/ws` is unavailable) so the remote server keeps its own live watchers active without an open browser there. With zero local tabs connected, peer `/ws` closes and idle HTTP polling runs every 30 s so daily spend stays current.
- **Wire contract & provenance:** Imported sessions drop synthetic `provider === 'git'` repository placeholders and already-remote rows (preventing peer loops), rehydrate compacted `gitEvents` before re-compacting the combined roster, and carry `host: { id, label, remote: true }` (local sessions omit `host`). Colliding IDs are defensively namespaced as `peer:<id>:<sessionId>`. On peer disconnect, cached sessions remain visible briefly, mark `freshness.state = 'stale'` and `signalStale = true` after 15 s, and clear after 45 s.
- **Detail proxying:** `GET /api/session-detail` and `POST /api/session-details` proxy remote session IDs to their owning peer with a 5 s cache and stale/unavailable fallback, while local sessions resolve synchronously as before.

## Usage and quota

`GET /api/usage` returns the same object that rides on every WebSocket `init` and `update` as `usage`. Clients feature-detect the newer fields, which older servers omit.

- `provider: 'claude'`, `account: { subscriptionType, rateLimitTier }` and `activity: { today, thisWeek }`, each `{ messages, sessions }` from `~/.claude/history.jsonl`.
- `quota`: the Claude windows as 0–1 ratios, `fiveHour` and `sevenDay`, with `fiveHourResetsAt` and `sevenDayResetsAt` in epoch ms. When `five_hour` lacks a usable ratio, a single unscoped `session` entry in `limits[]` can supply the ratio and reset time regardless of its `is_active` flag, setting `fiveHourSource` to `'limits'`. Similarly, when `seven_day` lacks a usable ratio, an active unscoped `weekly_all` entry in `limits[]` supplies `sevenDay` and `sevenDayResetsAt`. Both windows and reset times are null while `quotaAvailable` is false, including before the first good check, after the 30-minute freshness limit, or after HTTP 401 or 403.
- `quota.highestActiveLimit` holds the active Claude limit with the highest reported percentage as `{ kind, scope, severity, usedPercent, resetsAt }`. `scope` is null or `{ model }`, `usedPercent` is the reported percentage, and `resetsAt` is epoch ms or null. The field appears only with a usable active limit in the fresh account snapshot. It is account telemetry and is absent from session payloads.
- `quotaError` is `{ status, at }` for Claude checks against `GET https://api.anthropic.com/api/oauth/usage`. A 401 or 403 clears the snapshot immediately. A 429 keeps it within the freshness limit and delays the next check by 10–30 minutes according to `Retry-After`. `at` marks the beginning of that failure status. A successful refresh clears the error.
- `codex` comes from the newest `token_count.rate_limits` observation in local rollouts, or is null without one. It includes `credits: { balance, hasCredits, unlimited }` and the following fields.
  - `weekly` and `fiveHour` are each `{ usedPercent, windowMinutes, resetsAt }` or null. Windows of at least 1,440 minutes feed `weekly`. Shorter positive windows feed `fiveHour`. Missing durations fall back to secondary and primary respectively.
  - Top-level `usedPercent` (0–100), `windowMinutes` and `resetsAt` (epoch ms) describe the highest-use unexpired window. When all observed windows reset, both nested windows, `usedPercent` and `resetsAt` become null. `windowMinutes` can retain the previous duration.
  - `limitReached` reflects usage of at least 100% or a reported `rate_limit_reached_type`. It clears when all windows reset and affects only account displays.
  - `observedAt` is the record's own time, so it can be hours old when no Codex session is live.
  - `creditChange`, when present, is `{ delta, intervalMs, ageMs }`. `delta` is the newer finite balance minus the older one for the same private account and limit, calculated at the source decimal precision. A positive value is a balance rise, a negative value is a fall, and zero means the two readings agreed. `intervalMs` is the time between readings. `ageMs` is the age of `observedAt` when the payload was built, rounded down to whole minutes. Clients can use `observedAt` for a live age. Both readings must be within the last 30 minutes. The change measures the account balance only. Account and limit identifiers stay private.
- `glm`: optional GLM / z.AI Coding Plan account limits, or `null` when unconfigured/unavailable (zero network requests when no key is configured). When present, it is `{ plan, weekly, fiveHour, observedAt, error }`:
  - The server checks `GLM_MCP_API_KEY`, `ZAI_API_KEY` and `Z_AI_API_KEY` in order, then `$XDG_CONFIG_HOME/glm-acp-agent/credentials.json` (default `~/.config/glm-acp-agent/credentials.json`). Accepted file fields are `z_ai_api_key`, `apiKey`, `api_key` and `key`.
  - The default request is `GET https://api.z.ai/api/monitor/usage/quota/limit`. `GLM_QUOTA_URL` or `ACP_GLM_BASE_URL` can select an HTTPS host from `api.z.ai`, `open.bigmodel.cn` and `dev.bigmodel.cn`. The path stays fixed. Checks use a five-minute interval, 256 KiB cap and five-second timeout. An error-only result can carry `error: { status, at }` for 401, 403, 429 or `invalid-credential`.
  - `weekly` and `fiveHour` prefer `CREDIT_LIMIT` (falling back to `TOKENS_LIMIT`) and normalize to `{ usedPercent, used, limit, remaining, resetsAt }` (`usedPercent` clamped to 0–100, `resetsAt` ISO string or `null`). Any window whose `resetsAt` has already passed is `null` (unknown, never `0%`).
- `antigravity`: optional Antigravity account limits, or `null` when neither source is available. When present, it is `{ source, geminiWeekly, geminiFiveHour, sharedWeekly, sharedFiveHour, observedAt, error }`:
  - Primary (`source: 't3-cache'`): zero-network read-only parse of `~/.t3/caches/antigravity.json` (respecting `CLAUDEVILLE_T3_DIR`), stat-cached by `mtimeMs` + `size` with a 30-second poll throttle that pushes WebSocket overlay updates when the cache refreshes.
  - With an absent or stale (over six hours) cache, `source: 'oauth-api'` can use `~/.gemini/antigravity-cli/antigravity-oauth-token` or `providers/antigravity/<instance>/antigravity-acp/antigravity-oauth-token` under T3 `userdata/`, the Hobotnica root (`HOBOTNICA_HOME`, default `~/.local/share/hobotnica`) or its `userdata/`. The latest-expiring `access_token` with over 60 seconds left wins. The server never refreshes OAuth. It sends `POST /v1internal:retrieveUserQuotaSummary` to `daily-cloudcode-pa.googleapis.com` by default. The allowlist also includes `cloudcode-pa.googleapis.com`.
  - Each window (`geminiWeekly`, `geminiFiveHour`, `sharedWeekly`, `sharedFiveHour`) is `{ usedPercent, resetsAt, windowMinutes, label }` or `null`. Windows whose `resetsAt` is already in the past are `null` (unknown, never `0%`).

The Chronicle reads the selected local date from [`GET /api/spend`](#daily-spend) and from the browser's own IndexedDB record (`usageLedger:YYYY-MM-DD`), and shows the one with more tokens. Markdown and CSV use the displayed snapshot. The page lists the day's jobs with name, project, helpers and cost. Historical rows contain observed new tokens, cache reads, recorded cost and the largest project by new tokens, with a provider fallback when no project is attributed. The coverage start is included when known (epoch ms in CSV). A browser record covers activity ClaudeVille observed while open in that browser. Recorded cost can mix provider-reported values and API estimates. Per-model totals are unavailable for past days. A missing date, a recorded zero, and a ledger read error each have distinct output. The timeline remains available when its read succeeds.

## Daily spend

`GET /api/spend` returns `{ date, day, dates }` (plus `baselines` for today when live sessions have baselines). `day` is null when nothing was kept for that date, and `dates` lists the days that were. For today, `baselines` carries `[sessionId, baseline]` entries for sessions currently live in `world.agents` (omitted when empty) so the browser ledger can continue from server counters without recounting. A malformed `date` returns 400.

- `day` carries `tokens` (new tokens), `cacheRead`, `cost` (USD), an optional `unpricedTokens`, `coverageSince` (epoch ms) and the `projects`, `providers` and `jobs` rows. Today also has `sessions` and `helpers`, the IDs behind the `crew` counts.
- A job is a lead with everything it started: `key` (the lead's session ID), `name` (null when the session has none), `project`, `provider`, `crew`, `crewCost` and its totals. The 50 costliest are kept.
- `claudeville/services/spendJournal.js` counts the growth between session collections with the browser ledger's own rules (`SpendLedger`), about every 30 seconds while no page is open. A session that made its first request since the last collection, by the time in its transcript, counts in full. Other usage from before the server first saw a session is not counted.
- `~/.claudeville/spend.json` (mode `0600`, atomic writes at most once a minute and at shutdown) keeps 14 days and each session's last counters. A restart on the same day continues from them. Growth while the server was down across midnight is not counted. A file that cannot be read is kept beside the new one as `spend.json.unreadable-<time>`. `CLAUDEVILLE_SPEND_DIR` moves the file.

The page takes over the server's day once it holds at least as many tokens as its own, then rereads it every 30 seconds. Without the route it counts alone.

## Village weather

`GET /api/weather` requires `X-ClaudeVille-Weather: real-sky` to opt in. An ordinary GET returns `{ fetchedAt: null, hourly: null, refreshAt: null }` without contacting the provider. Coordinates come from the server’s timezone city table. The route ignores query parameters.

Opted-in responses are `{ zone, fetchedAt, hourly, refreshAt }` with `Cache-Control: no-store`. `zone` is the server's IANA timezone name, timestamps are epoch milliseconds, and `refreshAt` is the earliest next upstream attempt (1 hour ahead after a successful fetch; 1 minute ahead after a failed fetch while preserving the last valid forecast up to its 3-hour expiry). `hourly` contains parallel 120-hour arrays (72 past + 48 forecast) for `time` (epoch seconds in UTC), `weather_code`, `cloud_cover` (%), `precipitation` (mm), `snowfall` (cm), `wind_speed_10m` (km/h), `wind_direction_10m` (degrees from north), and `visibility` (m). A null `hourly` means the forecast is unavailable or expired. `fetchedAt` retains the last successful fetch time for the timezone if the forecast expires.

The same request includes optional `hourly.temperature_2m` (for cold breath) and optional `hourly.snow_depth` (non-negative finite metres or `null`, omitted when absent or malformed). `temperature_2m` contains 120 hourly air temperatures at two metres in °C (finite numbers from −90 through 60 or `null`; missing or malformed yields `temperature_2m: null` while other weather fields remain usable). Breath starts at or below 0 °C and stops at or above 1 °C. For an unknown hour, expired forecast, or modelled sky, frost or nighttime/dawn snow determines breath.

The village adapts forecast data from [Open-Meteo](https://open-meteo.com/) under [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/). The keyless endpoint is for [non-commercial use](https://open-meteo.com/en/terms).

## Chronicle Illuminator (opt-in local BYOK)

Generation requires an explicit Gemini key. `CLAUDEVILLE_GEMINI_API_KEY` takes precedence over the private `0600` file `~/.claudeville/illuminator-key.json`. `CLAUDEVILLE_ILLUMINATOR_DIR` overrides the storage directory. Ambient `GEMINI_API_KEY` is ignored. All six routes enforce the local Host/Origin guard and reject unsupported methods with `405`.

| Endpoint | Behavior |
| --- | --- |
| `GET /api/illuminator/status` | Returns `{ configured, keySource, model, plateCount, busy }` with `Cache-Control: no-store`. The key stays private. |
| `POST /api/illuminator/config` | Accepts `{ apiKey }` for atomic local storage or `{ clear: true }` to delete the file. Returns updated status. |
| `POST /api/illuminator/generate` | Takes a scene as the JSON body and returns plate metadata. Only one generation runs at a time (`429` if busy). |
| `GET /api/illuminator/plates` | Lists metadata newest first, including `ext` and `mimeType`. Optionally filter by `?dateKey=YYYY-MM-DD`. |
| `GET /api/illuminator/plate?id=<id>` or `HEAD /api/illuminator/plate?id=<id>` | Validates the plate ID and resolved path. GET returns the image with `X-Content-Type-Options: nosniff`. |
| `POST /api/illuminator/delete` | Accepts `{ id }` and removes the local image and metadata. |

`ChronicleStoryCompiler.js` validates the scene. `detailMode: "symbolic"` (default) accepts `dateKey`, `style`, `season`, `sky`, `arc`, bounded integer `counts` and up to four unique official sprite IDs in `cast`. `detailMode: "personalized"` also allows bounded, sanitized `projects`, `highlights`, `milestones`, `villagers`, `peakPeriod` and `dayNote`. Unknown fields, invalid values and paths in project names return `400`.

Only generation sends the compiled prompt and local image references to `https://generativelanguage.googleapis.com/v1beta/models/<model>:generateContent`. The server uses `CLAUDEVILLE_ILLUMINATOR_MODEL` (default `gemini-nano-banana-3`), an `x-goog-api-key` header, no redirects and a 45-second timeout. It caps responses at 18 MiB and validates image bytes before saving the image and sanitized metadata under `~/.claudeville/plates/` by default.

## WebSocket messages

`/ws` sends JSON text frames. A full frame, `init` (on connect and on resync) or `update`, carries `sessions`, the git-event tables, `collisions`, `teams`, `usage`, `seq`, `scanning`, `staleAt` and `timestamp`. A client that sent `{ type: 'hello', deltas: true, deltaVersion: 2 }` also receives `update-delta` patches between full frames ([framing and sequencing](design-decisions.md#hand-written-websocket-framing)).

A collision's `kind` is `write-write` (two sessions wrote one file, the only alarm), `read-write` (a session read what another wrote; a helper reading its own lead's file is a handoff and is left out) or `write-write-worktree` (one repository file written in two worktrees, which meets at merge). For the last one `project` is the repository root, `path` is relative to the checkout and `overlapKind` is always `recent`.

Each session's `gitEvents` array holds short aliases for keys in `gitEventsById`. The table stores compact positional rows. Each row starts with presence masks for the sorted `gitEventFields`, followed by the values for its present fields. `gitEventStringTables` maps selected field indexes to dictionaries for repeated strings. This encoding also appears in `GET /api/sessions`. The client decoder also accepts keyed event objects as table rows.

An `update-delta` carries `deltaVersion: 2`, `baseSeq`, `seq`, `patch`, `scanning`, `staleAt` and `timestamp`. Apply JSON Patch `add`, `remove` and `replace` to the matching keyed baseline (`sessionsById` plus `sessionOrder` and shared fields). On a sequence gap request a resync. A Git table with more than one edit or a session subtree with more than ten edits can become one replacement when smaller or needed to stay within the operation budget. When only `scanning` or `staleAt` changes (including clearing a provisional `init` on an unchanged roster), the server can send a scan-only `update-delta` with `patch: []` carrying the updated `scanning` and `staleAt` fields instead of a full frame.

The serialized patch must fit **4,000 operations and half the serialized full-state size (clamped between 65,536 and 1,048,576 UTF-8 bytes)** and be strictly smaller than the serialized full state. Otherwise the server sends a full update. Full frames also cover invalid session keys, replacement of the only session without shared Git fields, and the next changed broadcast after the two-minute snapshot interval (`CLAUDEVILLE_DELTA_SNAPSHOT_INTERVAL_MS`). Unchanged state stays quiet.

When a write signals backpressure (or exceeds the **4 MiB** soft buffer threshold), further broadcasts coalesce into one current-sequence full update while draining. On drain, queued controls go first, keeping the latest per kind (`init` and `snapshot-error` share a slot). A write exceeding the **16 MiB** hard buffer cap or failing to drain for **30 s** closes the socket.

The top bar shows `STALE` after more than 30 seconds of an unfinished scan, a gap in successful polls or silence on a socket that missed a heartbeat. A scan ages from `staleAt` even while pongs arrive. A closed socket shows `RECONNECTING` immediately. The grace period leaves polling, heartbeats and retries unchanged.

- `server: { version, bootId }` rides on every full frame, never on a delta. It holds the `package.json` version and a random id minted at boot. `WebSocketClient` remembers the first identity it sees and emits `ws:server-changed` `{ from, to, versionChanged }` once per new identity, so a long-lived tab can offer a reload after a restart (`versionChanged: false`) or an upgrade.
- `{ type: 'resync' }` asks for a fresh baseline, answered by an `init`. Outside the 5 s fresh window, the server replaces the baseline and advances `seq` by refolding current overlays onto the last collected rows (`overlayOnly: true`) without running an inline transcript scan; if a provider scan is pending, `init` reports `scanning: true` and the scan lands on the backed-off schedule as a delta on the new sequence. Within 5 s of the last baseline-replacing resync, the canonical snapshot answers at its current sequence (no refold, sequence advance, or peer frames), so a resync burst stays cheap while the client's 10 s watchdog retry lands outside that window. If a scan is already running or no baseline can be built, the reply is `{ type: 'snapshot-error', code: 'snapshot-unavailable' }`. The client re-sends an unanswered resync after 10 s and drops the socket for a reconnect after a second miss.
- `{ type: 'ping' }` is answered with `{ type: 'pong', timestamp }`, and `WebSocketClient` sends one every 20 s. A quiet, healthy village receives no broadcasts (unchanged payloads are skipped), so liveness keys on the last message of any kind, never on snapshot age. No message within 10 s of a ping sets `stale: true` and `lastErrorCode: 'link-silent'` on `ws:state` (which also carries `lastMessageAt`), and a second unanswered ping drops the socket for a reconnect. The server's own 30-second heartbeat (protocol ping frames) closes a client silent for 90 s, except on the first tick after the server process itself was paused.
- `{ type: 'focus', sessionId, timestamp }` is pushed by the server in response to `POST /api/focus`. The client selects and frames that agent, queuing the command for up to 5 s if the agent has yet to arrive. With `mode: "follow"`, the frame carries the mode and the client uses its in-app camera follow.
- `{ type: 'focus-external', threadId, subagentId?, childThreadId? }` relays from the browser to Hobotnica's fixed loopback `http://127.0.0.1:${CLAUDEVILLE_HOBOTNICA_PORT || 3873}/api/cockpit/focus` with `Authorization: Bearer <token>` read from the `0600` bridge token file, replying `{ type: 'focus-external-result', ok, delivered?, statusCode?, reason? }`. HTTP 202 or a body with `delivered: false` gives `ok: false`, `delivered: false` and `reason: 'no_cockpit'`. Otherwise HTTP 200 gives `ok: true` and `delivered: true`. Other HTTP failures return `ok: false` and `statusCode`. Reasons also include `busy` (one relay in flight per socket), `rate_limited` (500 ms minimum interval), `invalid_request`, `unconfigured`, `timeout` (2 s) and `unreachable`.

The server does not enable CORS and rejects `OPTIONS` requests. Missing or invalid routes receive JSON error responses. Static routes serve only the client: `/`, `/m/` and `/strip/` (one shell, with `/m` and `/strip` also accepted), its manifests and icons, and `src/`, `css/`, `assets/` and `vendor/`. Server source and agent docs under `claudeville/` return 404.

With `npm run dev` running, inspect provider detection and session discovery:

```bash
curl http://localhost:4000/api/providers
curl http://localhost:4000/api/sessions
curl -H 'X-ClaudeVille-Request: 1' 'http://localhost:4000/api/sessions?force=1'
```

These responses can contain private paths and session content; redact them before sharing.

For server ownership and lifecycle, see [the runtime guide](../claudeville/CLAUDE.md). For provider payloads and parsing, see [the adapter contract](../claudeville/adapters/README.md).
