# Troubleshooting

This guide covers the failure modes a new contributor or first-time user is most likely to hit during the first hour with ClaudeVille. Each entry names the symptom, gives the underlying cause, and either points at a fix or notes that the behavior is expected.

The dashboard observes local AI CLI session files. It writes nothing back to those CLIs. Most "missing data" symptoms therefore come from the upstream CLI not having produced data yet, not from a ClaudeVille bug.

## "No providers detected" / `/api/providers` has an empty provider list

Start with Node `>=22.13.0`. Check the server user's readable sources. Most adapters detect a provider home (`~/.claude/`, `~/.codex/`, `~/.gemini/`, `~/.gemini/antigravity-cli/`, `~/.grok/`, `~/.kimi-code/`). OpenCode needs `~/.local/share/opencode/opencode.db` and OMP needs `~/.omp/agent/sessions/`. DeepSeek and GLM MCP use `~/.local/state/deepseek-cc-mcp/` and `~/.local/state/glm-cc-mcp/` by default.

The GLM adapter (`zai`) also activates for a standalone GLM ACP session directory or a T3 Code or Hobotnica state database. These orchestration sources enrich existing providers. Check the paths below even if no MCP journal exists.

Run a session in an installed CLI and check `/api/providers` again. To explore without a CLI, open `http://localhost:4000/?sim=1`.

## Providers detected, but `/api/sessions` is empty

Ordinary session discovery uses `ACTIVE_THRESHOLD_MS` in `claudeville/server/watchManager.js`, currently `2 * 60 * 1000` (two minutes). A session that has not produced recent activity may therefore be absent when the server starts.

This is not a universal two-minute expiry. Once observed, unresolved `tool_pending` sessions can remain as stale residents for up to 45 minutes after their last live observation, with a cap of 24 retained sessions. Hook-derived waits expire after 30 minutes from their signal. A finished lead stays listed as “your move” until its next prompt, until you settle its thread in Hobotnica or T3 Code, or for 45 minutes when neither runs it. Finished subagents and headless runs are not retained by the server; the browser normally retains a departed record for 90 seconds before it becomes eligible for eviction. The visible exit starts immediately. These rules live in [`sessionResidency.js`](../claudeville/services/sessionResidency.js), and stale residency does not prove the CLI is still running or waiting for approval.

On Linux, a live process keeps its session in the roster however long it has been quiet, idle at the prompt included: a Claude main with a live `~/.claude/sessions/<pid>.json` entry, or an Antigravity conversation a live agy process holds (`presence/<conversation-id>.lock`). The villager leaves when the process exits. Providers with no process evidence still age out on the ordinary schedule.

Confirm by running a CLI command in a real session, then refresh `/api/sessions` within two minutes.

Provider scan windows also matter:

- Claude uses recent `history.jsonl` entries to find active sessions, then checks recent project/session files.
- Codex scans recent date folders under `~/.codex/sessions/YYYY/MM/DD/` and filters by file activity.
- Gemini reads recent chat JSON files under `~/.gemini/tmp/<project_hash>/chats/`.
- Antigravity reads conversation step transcripts under `~/.gemini/antigravity-cli/brain/<conversation-id>/.system_generated/logs/transcript.jsonl` (plus best-effort discovery of `~/.gemini/antigravity/`, `~/.gemini/antigravity-ide/` and T3 Code's `~/.t3/userdata/providers/antigravity/<instance>/antigravity-acp/`), paired with `history.jsonl`, explicit `/rename` titles in `annotations/<conversation-id>.pbtxt`, and `cache/last_conversations.json`.
- For Hobotnica Antigravity, check both `$HOBOTNICA_HOME/userdata/providers/antigravity/<instance>/antigravity-acp/` and `$HOBOTNICA_HOME/providers/antigravity/<instance>/antigravity-acp/`. The default root is `~/.local/share/hobotnica`.
- T3 Code and Hobotnica expose lineage and GLM ACP sessions through read-only `~/.t3/userdata/statev2.sqlite` and `$HOBOTNICA_HOME/userdata/statev2.sqlite`. A database layout the adapter does not know shows as a degraded provider with `UNRECOGNIZED_SCHEMA`. Check the [Hobotnica bridge](local-api.md#hobotnica-bridge) separately for push-only z.AI or DeepSeek rows. A silent instance goes stale at 30 seconds and drops at 60 seconds.
- Grok reads session summaries and chat history under `~/.grok/sessions/<url-encoded-cwd>/<session-id>/`.
- Kimi Code sessions are read from `~/.kimi-code/sessions/<workspace>/<session_uuid>/agents/<agent>/wire.jsonl` and mapped back to projects through `~/.kimi-code/session_index.jsonl`.
- OpenCode reads recent rows from `~/.local/share/opencode/opencode.db` in read-only mode.
- OMP reads JSONL sessions and nested agent transcripts under `~/.omp/agent/sessions/`.
- DeepSeek MCP (`deepseek-cc-mcp`) reads thread state under `~/.local/state/deepseek-cc-mcp/` (or `DEEPSEEK_CC_STATE_DIR`).
- GLM MCP (`glm-cc-mcp`) reads thread state under `~/.local/state/glm-cc-mcp/` (`CLAUDEVILLE_GLM_STATE_DIR` or `GLM_CC_STATE_DIR`).
- Standalone GLM ACP reads `~/.local/state/glm-acp-agent/sessions/*.json` (`CLAUDEVILLE_GLM_ACP_SESSION_DIR`). Matching database sessions take precedence by native ID.
- Some detail lookups can search a wider window than the active-session list, so a detail URL may work for a session that no longer appears as active.

Harbor can show commits even when the village is empty. If no live session covers a repository, ClaudeVille reports its Git activity through a synthetic `Repo Watch` record in `/api/sessions`. This record feeds Harbor and Chronicle without adding a villager, an agent row or a working count. Its detail endpoint explains why there is no transcript.

The Git scan defaults to `~/Documents/git`. Use `CLAUDEVILLE_REPOSITORY_SCAN_ROOT` to narrow it, `CLAUDEVILLE_REPOSITORY_SCAN_MAX` to cap it or `CLAUDEVILLE_DISABLE_GIT_ENRICHMENT=1` to turn off Git enrichment.

## Permission prompts are inferred or arrive late

On Linux, a Claude main can report an approval directly from its session registry without hook setup. Look for `signalSource: 'registry'` and `waitReason` in `/api/sessions`. The adapter verifies the process start time and publishes only the wait category. A stale or unrecognized registry record falls back to the transcript.

Transcript parsing remains the default and requires no configuration. An elapsed tool duration never proves a permission prompt: long builds remain work, while explicit question/review tools and approval hooks provide waiting evidence. The route accepts the normalized schema `{ provider, sessionId, cwd, ts, kind, tool, input, decision? }` at `POST /api/ingest/hook`, keeps at most 2048 sessions in memory, and never persists or logs request bodies. `kind` must be a supported lifecycle event such as `PreToolUse`, `PostToolUse`, or `Stop`. `input` may contain only operator-facing command/path context; displayed detail is secret-stripped and capped at 200 characters. This is the canonical payload schema; other documentation should link here instead of duplicating it.

All examples use `curl --max-time 1 -s -X POST http://127.0.0.1:4000/api/ingest/hook` and, where supported, an asynchronous hook so a stopped dashboard does not block the CLI. They require `jq`. If ClaudeVille runs with `CLAUDEVILLE_INGEST_TOKEN`, export the same value into the CLI environment; the helpers always send it in `X-ClaudeVille-Ingest-Token` (an empty value is harmless when the server token is unset).

This repository dogfoods Claude Code ingestion through the committed `.claude/settings.json`. It is inert unless Claude Code is launched with `CLAUDEVILLE_DOGFOOD_HOOKS=1`; if the server requires authentication, also export `CLAUDEVILLE_INGEST_TOKEN`. The hook accepts `PreToolUse`, `PostToolUse`, `Stop`, `SessionStart`, `SessionEnd`, `SubagentStart`, `SubagentStop`, `UserPromptSubmit`, `PermissionRequest`, and `Notification` scoped to `permission_prompt` (other notifications are ignored). SessionStart still prints the repository summary as well as sending the opt-in event. The hook maps `session_id` to `sessionId`, preserves the accepted `hook_event_name` as `kind`, and forwards only `tool_name`, `cwd`, a reception-time `ts`, and the first available `tool_input.command`, `file_path`, `pattern`, or `description`. Prompts, notification prose, transcript paths, file contents, tool results, and all other input fields are discarded before the request. The built-in request times out after 150 ms and always fails open, so a stopped dashboard cannot block Claude Code. `SessionEnd` supplies explicit `sessionEndedAt` presence evidence, retained for up to 30 minutes or until a session/turn-start hook or newer recorded turn; `Stop` closes only the turn, not the session. `SubagentStop` closes nothing: Claude Code sends it under the lead's session ID while the lead keeps working.

For Codex CLI lifecycle hooks, save the analogous executable helper as `~/.config/claudeville/ingest-codex-hook`:

```sh
#!/bin/sh
jq -c '{
  provider: "codex",
  sessionId: .session_id,
  cwd: .cwd,
  ts: (now * 1000 | floor),
  kind: .hook_event_name,
  tool: (.tool_name // null),
  input: ((.tool_input.command? // .tool_input.file_path? // .tool_input.path? // .tool_input.description? // null) | if type == "string" then .[0:200] else . end),
  decision: (.permission_mode // null)
}' | curl --max-time 1 -s -X POST http://127.0.0.1:4000/api/ingest/hook \
  -H 'Content-Type: application/json' \
  -H "X-ClaudeVille-Ingest-Token: ${CLAUDEVILLE_INGEST_TOKEN:-}" \
  --data-binary @- >/dev/null 2>&1 || true
```

Add these Bash lifecycle entries to your own `~/.codex/hooks.json`; Codex only emits `PreToolUse`/`PostToolUse` for Bash in the verified CLI payload, while `PermissionRequest` is the exact approval signal.

```json
{
  "hooks": {
    "PreToolUse": [{
      "matcher": "Bash",
      "hooks": [{ "type": "command", "command": "~/.config/claudeville/ingest-codex-hook", "async": true, "timeout": 1 }]
    }],
    "PermissionRequest": [{
      "matcher": "Bash",
      "hooks": [{ "type": "command", "command": "~/.config/claudeville/ingest-codex-hook", "async": true, "timeout": 1 }]
    }],
    "PostToolUse": [{
      "matcher": "Bash",
      "hooks": [{ "type": "command", "command": "~/.config/claudeville/ingest-codex-hook", "async": true, "timeout": 1 }]
    }],
    "Stop": [{
      "hooks": [{ "type": "command", "command": "~/.config/claudeville/ingest-codex-hook", "async": true, "timeout": 1 }]
    }]
  }
}
```

Codex's legacy `notify` setting is a different interface: it passes one argv JSON object with kebab-case keys. Save this executable helper as `~/.config/claudeville/ingest-codex-notify`; it maps `thread-id` to `sessionId` and `type` to `kind` without sending `input-messages` or assistant text:

```sh
#!/bin/sh
printf '%s' "$1" | jq -c '{
  provider: "codex",
  sessionId: ."thread-id",
  cwd: .cwd,
  ts: (now * 1000 | floor),
  kind: .type,
  tool: null,
  input: null,
  decision: null
}' | curl --max-time 1 -s -X POST http://127.0.0.1:4000/api/ingest/hook \
  -H 'Content-Type: application/json' \
  -H "X-ClaudeVille-Ingest-Token: ${CLAUDEVILLE_INGEST_TOKEN:-}" \
  --data-binary @- >/dev/null 2>&1 || true
```

Point the legacy `notify` array in your own `~/.codex/config.toml` at that helper, using its absolute path (Codex appends the one JSON argument):

```toml
notify = ["/bin/sh", "/home/YOU/.config/claudeville/ingest-codex-notify"]
```

Its verified `approval-requested` type produces an exact wait signal, but it has no verified tool input, so it cannot add command/path detail by itself.

Gemini CLI's verified [`BeforeTool` and `AfterTool` hooks](https://geminicli.com/docs/hooks/reference/) carry `session_id`, `cwd`, `hook_event_name`, `tool_name`, and `tool_input`. Save this executable helper as `~/.config/claudeville/ingest-gemini-hook`:

```sh
#!/bin/sh
jq -c '{
  provider: "gemini",
  sessionId: .session_id,
  cwd: .cwd,
  ts: (now * 1000 | floor),
  kind: .hook_event_name,
  tool: (.tool_name // null),
  input: ((.tool_input.command? // .tool_input.file_path? // .tool_input.path? // .tool_input.query? // .tool_input.pattern? // .tool_input.description? // null) | if type == "string" then .[0:200] else . end),
  decision: null
}' | curl --max-time 1 -s -X POST http://127.0.0.1:4000/api/ingest/hook \
  -H 'Content-Type: application/json' \
  -H "X-ClaudeVille-Ingest-Token: ${CLAUDEVILLE_INGEST_TOKEN:-}" \
  --data-binary @- >/dev/null 2>&1 || true
```

Add both events to your own Gemini CLI `settings.json`. Gemini hook timeouts are milliseconds, so `1000` matches the curl cap:

```json
{
  "hooks": {
    "BeforeTool": [{
      "matcher": ".*",
      "hooks": [{ "type": "command", "command": "~/.config/claudeville/ingest-gemini-hook", "timeout": 1000 }]
    }],
    "AfterTool": [{
      "matcher": ".*",
      "hooks": [{ "type": "command", "command": "~/.config/claudeville/ingest-gemini-hook", "timeout": 1000 }]
    }]
  }
}
```

`BeforeTool` maps to a transient `tool_pending` overlay with the sanitized command/path detail. `AfterTool` clears that pending state back to working.

Google Antigravity (`agy`) reads command hooks from `hooks.json` in a customization root: `.agents/hooks.json` in a project, or `~/.gemini/config/hooks.json` globally. Its six events are `SessionStart`, `PreToolUse`, `PostToolUse`, `PreInvocation`, `PostInvocation`, and `Stop`, with camelCase stdin payloads (`conversationId`, `hookEventName`, `toolCall.name`, `toolCall.args.CommandLine`, `cwd`). The Antigravity adapter needs no hooks: agy writes each step to its transcript as it happens, it has no approval or permission event, and it runs hooks synchronously, so every handler delays the agent loop. Each handler must print JSON on stdout. `node scripts/agent-hooks/antigravity-hook.cjs` forwards an event to `POST /api/ingest/hook` and prints `{}`, which is a valid answer only for `SessionStart`, `PostToolUse`, `PreInvocation`, and `PostInvocation`. **Never register it, or any forwarder, on `PreToolUse` or `Stop`.** Both require a `decision`; every `PreToolUse` decision (`allow`, `deny`, `ask`, `force_ask`) changes permissions, and agy does not document what an answer without one does.

If the overlay does not appear, POST one normalized fixture with `curl`, confirm a `202` response, and fetch `/api/sessions` immediately. A `401` means the token header does not match; `403`/`421` means the Origin/Host is not local; `400` means the provider, event, session id, or JSON is invalid. Match the returned public session, not just the HTTP acceptance: Codex hook thread IDs and Gemini payload session IDs can differ from dashboard filename IDs, and matching is provider-qualified. Ordinary overlays stop merging after 10 seconds and expire after 30 seconds. Exact unanswered approvals instead become last-observed waits after 10 seconds; a resolving hook/newer recorded turn clears them, and a 30-minute bound prevents indefinite retention.

A hook only overlays an already-discovered provider session. An unknown ID cannot create a resident. Check the cached roster and provider/source-ID match before investigating transcript latency. The first quiet overlay flushes immediately, then ordinary overlays coalesce inside a 250 ms window (extending up to 750 ms under heavy roster or scan load). Approval and urgent hook transitions bypass this delay. Hook delivery and expiry do not wait for a backed-off transcript scan (the separate scheduler contract is in [`claudeville/CLAUDE.md`](../claudeville/CLAUDE.md), *Server*), so a still-missing overlay is not fixed by lowering polling intervals.

## WebSocket never connects / port 4000 collision (`EADDRINUSE`)

The port is hardcoded at `claudeville/server.js` (`const PORT = 4000;`). On startup, `server.on('error', ...)` prints `Port 4000 is already in use.` when the new server cannot bind. An existing listener may still answer requests.

Identify the listener before restarting anything.

```bash
lsof -i :4000
# or
ss -ltnp | grep 4000
```

The README and both `CLAUDE.md` files assume port 4000. See `docs/design-decisions.md` for why it is hardcoded.

If the browser shows a blank page but the port is open, first confirm there is only one listener:

```bash
ss -ltnp '( sport = :4000 )'
```

Stale `node claudeville/server.js` processes can make repeated curl/browser tests disagree. Do not kill a listener in a shared checkout unless ownership is clear and the user has approved process cleanup.

## Port is open, but `/` or `/api/sessions` hangs

Treat zero-byte HTTP timeouts as backend evidence before debugging canvas rendering:

```bash
curl -v -m 3 http://127.0.0.1:4000/
curl -v -m 3 http://127.0.0.1:4000/api/sessions
curl -v -m 3 http://127.0.0.1:4000/api/providers
```

If `/api/sessions` hangs, time adapter aggregation. The previous expensive path was Claude subagent discovery scanning broad `~/.claude/projects/*` trees. Benchmark `getAllSessions(120000)` and each adapter before changing frontend code.

If `/` hangs while `claudeville/index.html` is readable and `/api/providers` eventually returns JSON, inspect `handleStaticFile` in `claudeville/server/httpStatic.js`. The root route should strip query strings, map `/` to `index.html`, stay inside the `claudeville/` static directory, and avoid stalled response streams.

## `/api/usage` returns nulls or partial data

`claudeville/services/usageQuota.js` collects each account independently without spawning a CLI. Check the affected source in the [usage payload](local-api.md#usage-and-quota).

- **Claude** reads subscription metadata from `~/.claude/.credentials.json` and activity from `~/.claude/history.jsonl`. A subscription and OAuth token enable `GET https://api.anthropic.com/api/oauth/usage`. A missing or expired snapshot yields `quotaAvailable: false` and null windows. A fresh seven-day window or active limit alone can make `quotaAvailable` true. A single unscoped `session` limit can supply `fiveHour` with `fiveHourSource: 'limits'`.
- **Codex** reads the latest `token_count.rate_limits` in local rollouts. Check `observedAt`. Reset windows become null until another observation arrives. Once all windows reset, `limitReached` clears.
- **GLM / z.AI** checks `/api/monitor/usage/quota/limit` only with a key from `GLM_MCP_API_KEY`, `ZAI_API_KEY`, `Z_AI_API_KEY` or the GLM ACP credentials file (default `~/.config/glm-acp-agent/credentials.json`). Check `glm.error` if both windows are missing.
- **Antigravity** prefers `~/.t3/caches/antigravity.json` (`CLAUDEVILLE_T3_DIR`). If absent or over six hours old, the Cloud Code fallback needs a standalone, T3 or Hobotnica Antigravity token valid for more than 60 seconds. ClaudeVille never refreshes it.

Claude's `quotaError: { status, at }` records when the current failure began. HTTP 401 or 403 clears the snapshot immediately. Check the account's access and sign in again in Claude Code if necessary. HTTP 429 retains the snapshot within its 30-minute freshness limit. The usual five-minute polling interval backs off to at least ten minutes, honoring a longer `Retry-After` up to 30 minutes. Other network failures leave the last good snapshot to age out.

## Cost numbers look wrong

Check `cost.source` before comparing totals. For Claude, `provider` uses a reported total, `mixed` adds estimated usage since the last reported total after resume, and `estimate` prices observed tokens locally. One-hour Claude cache writes cost twice the input rate. The server and browser share one generated ESM resolver, `claudeville/src/config/models.generated.js`, built from `models.json`.

DeepSeek-backed OpenCode sessions still use `provider: "opencode"` but resolve DeepSeek rates from the model string. OMP sessions backed by z.AI keep `provider: "omp"` but resolve GLM 5.3 / GLM 5.3 Flash rates and the `zai` identity from the model string, which surfaces as `zai/glm-*` from the `model_change` record or as the bare `glm-*` id once assistant messages arrive. Grok sessions currently surface cumulative `contextWindow` occupancy from ACP metadata rather than a full input/output split, so estimated cost often stays near zero until richer usage is written on disk. An unmatched model uses its provider's `defaults` entry.

Claude Opus 5.6 and 5.5, Sonnet 5.6 and 5.5, and Haiku 5.5 have dedicated rates. For Haiku 5.5, check each request separately. Add input tokens, cache reads and cache writes. At 100,000 prompt tokens the base rate still applies. Above 100,000 the Claude adapter estimates the whole request at five times the base rate, including output. A session can exceed 100,000 tokens across many short requests without triggering that tier. [Static pricing estimates](design-decisions.md#static-pricing-estimates)

If a model is missing or its price has changed, update one row in `claudeville/src/config/models.json`, run `npm run models:generate`, inspect it with `npm run models:resolve -- <provider> <model>`, and run the model registry and pricing tests before verifying browser and `/api/sessions` cost displays.

## World looks flatter than the screenshots, runs the Canvas renderer, or you need a different GPU backend

On desktop, ClaudeVille prefers hardware WebGPU in Chromium and uses WebGL2 in Safari and Firefox by default. WebGL2 may also present the first frames while WebGPU compiles.

If a badge appears beside FPS, hover over it or focus it with Tab for recovery instructions.

- **WEBGL2** means WebGPU worked before or you requested it, but it could not start or keep running. If the tooltip says ClaudeVille is retrying, keep the World visible. It switches back automatically when WebGPU recovers. If retries have stopped, reload to try again.
- **CANVAS** has two causes, and the tooltip says which. If WebGPU is unavailable and WebGL2 could not take over, the retry advice for **WEBGL2** applies. If the GPU process crashed, the World stays on Canvas until you reload. This happens on a second crash within two minutes, or on the first if the browser blocks session storage. If crashes repeat, see [Desktop graphics reset or compositor crash](#desktop-graphics-reset-or-compositor-crash-while-claudeville-is-open).

Normal startup, browsers without WebGPU, `?postfx=0` and deliberately selected WebGL2 or Canvas modes show no badge. After a GPU crash reload, ClaudeVille treats a missing adapter as temporary for 10 minutes and retries startup automatically.

In **Settings → Surface Relief**, try Off, Subtle (default) and Rich while looking at sunlit paving. Check the active backend with **Shift+D**.

- **WebGPU** needs Frontier surface depth for full relief on terrain and landmarks. If the control is disabled, check for the mobile profile, `?frontier=0` or reduced quality.
- **WebGL2** lets you change the setting, but only the ground responds and only with Frontier enabled. Remove `?frontier=0` and reload before comparing modes.
- **Canvas** keeps relief off and disables the control.

On desktop, `?sim=1` leaves Frontier relief off by default on both GPU backends. Use `?sim=1&frontier=1` to compare relief modes in a simulation.

ClaudeVille draws a GPU world only on a hardware rasterizer. When the browser's WebGL2 runs on a software rasterizer, or its only WebGPU adapter is a fallback (software) one, the World uses the Canvas renderer instead. Software rasterizers include SwiftShader (hardware acceleration off, a blocklisted GPU, headless Chromium, many VMs and remote desktops), llvmpipe/lavapipe (Linux without a GPU driver) and the Microsoft Basic Render Driver. On a software rasterizer the resident shaders stall the first frame for seconds and then hold the page at a few frames per second. To check which backend is active and why:

```js
window.__claudeVilleApp.renderer.worldRendererMode    // 'webgpu', 'webgl' or 'canvas'
window.__claudeVilleApp.renderer.worldBackendReason   // e.g. 'default · webgpu ready · webgl2 hardware'
```

The same selection opens the Shift-D overlay as short rows: `world backend: <mode> · <selection>`, then `session: …` when a session policy overrode the selection (the GPU-crash Canvas world below), `webgpu: …` and `webgl2: …`; the console logs the full line once per change (`[IsometricRenderer] world backend: …`). Under the GPU world's rows, `display:` names HDR, P3 and the dynamic range, `canvas:` the configured canvas format, colour space and tone mapping, and `gpu errors outside the frame: N` counts GPU errors the World did not cause (the browser's own work on the device, such as its copy of the canvas for a page readback): they are logged, never a World failure.

If the WebGPU world fails while running (a frame throws, its own frame work raises a validation or out-of-memory error, or its device is destroyed or cannot be rebuilt), the World switches to a fresh WebGL2 world and the reason reads `webgpu failed in frame: <stage>: <message>`. A failure found between frames (a validation error, a destroyed device) holds the last presented frame for about half a second while the WebGL2 world builds and the terrain re-bakes off the frame, then switches; a frame that throws is drawn again on WebGL2 in the same task. Nothing black or half-drawn is presented either way. Without WebGL2 it stays on the Canvas world (`… · WebGL2 unavailable`). A plain WebGPU device loss the browser causes (`reason: 'unknown'`) rebuilds the device in place instead.

For repeated non-GPU frame errors, the `World <stage> failed: … Retrying automatically.` warning stays visible until recovery. `FPS idle` during this outage does not mean a permanent pause: World retries with bounded backoff. Inspect the named stage/message and `world:frame-error` diagnostics; the lifecycle, reporting limits and recovery contract are in the [World README](../claudeville/src/presentation/character-mode/README.md#event-bus-integration).

To force a backend, add a URL flag (an explicit flag always wins):

- `?renderer=webgl` forces the WebGL2 world on any WebGL2 browser (slow on a software rasterizer). Use it if the WebGPU world misbehaves in Chrome.
- `?renderer=canvas` forces the Canvas world; `?postfx=0` gives the Canvas world with no GPU layer at all.
- `?renderer=webgpu` forces the WebGPU world where it can start (the opt-in in Safari); if it cannot start, the World falls back to WebGL2, then Canvas.

To confirm the rasterizer, open `chrome://gpu`: look for "WebGL: Software only", "WebGPU: Disabled" or a SwiftShader renderer. Turning on "Use graphics acceleration when available" (Chrome settings, System) and restarting the browser brings the GPU world back. Headless Playwright captures get a GPU world only with the per-platform flags in `gpuLaunchArgs` (`scripts/smoke/support/chromium.mjs`: `--use-angle=metal` on macOS, `--use-angle=vulkan --enable-features=Vulkan --enable-unsafe-webgpu` on Linux, plus `--ignore-gpu-blocklist --enable-gpu-rasterization`), which give WebGPU by default, or with `?renderer=webgl`; plain headless Chromium has no WebGPU adapter and captures the Canvas world.

**Missing terrain on Linux with NVIDIA.** If the island disappears in Chrome with `--enable-features=Vulkan`, try relaunching with `--disable-features=Vulkan` instead. On affected systems Chrome can upload the terrain canvas as transparent. Check **Shift+D** to confirm which backend is running after the restart.

**Settings → HDR highlights by backend.** Only the WebGPU world presents HDR. On WebGPU the row is live: on an HDR screen (`(dynamic-range: high)`) Subtle or Full lets lamps, fires, action-needed marks and release moments glow brighter than white (lamp halos are dropped while HDR shows), and on an SDR screen it says the screen gets the standard picture; the copy follows the screen while Settings is open. Safari's opt-in WebGPU has no extended canvas tone mapping: after its first HDR attempt the row is disabled with "This browser cannot show HDR on a web page". On WebGL2 (Safari, Firefox, `?renderer=webgl`, or Chrome while WebGPU cannot start) and on Canvas the row is disabled with "Needs the WebGPU renderer": those renderers always show the standard picture. A disabled row stays in the tab order (`aria-disabled`, its reason as the description) so keyboard and screen-reader users hear why. A Display P3 screen gets the wider-gamut status and lamp colours on either GPU world, and the overlay's reserved inks drop back to sRGB when the window moves to an sRGB screen.

## Desktop graphics reset or compositor crash while ClaudeVille is open

First distinguish an app crash from a system graphics-stack reset. On Linux/KWin/amdgpu systems, collect recent warning-level evidence:

```bash
journalctl -b --no-pager -p warning..alert | rg -i 'amdgpu|drm|gpu|reset|GL_CONTEXT|kwin|Xwayland|chrome|chromium|oom|killed process'
watch -n 1 'free -h; ps -eo pid,comm,%cpu,%mem,rss --sort=-rss | head -n 15'
```

ClaudeVille exposes lightweight browser/server counters for manual checks:

```js
window.__claudeVillePerf.canvasBudget()
```

```bash
curl http://localhost:4000/api/perf
```

If the journal shows GPU ring timeouts, compositor `GL_CONTEXT_LOST`, or Xwayland/browser core dumps without OOM-killer entries, treat it as a graphics-stack reset. ClaudeVille reduces load by stopping the World loop in Dashboard, releasing viewport/GPU and volatile derived caches, and capping canvas backing-store pixels; committed source art remains resident for network-independent return and context recovery. Driver/compositor resets can still originate below the app.

`gpu/GpuWorldRendererShared.js` budgets 256 MiB for unconstrained desktop WebGPU and 160 MiB for mobile, constrained WebGPU and WebGL2. The texture cache also trims above 768 keys. The budget includes allocations beyond cached textures and does not measure total browser memory.

**A GPU-process crash** (the browser's GPU process restarting: a driver reset, a GPU switch on some laptops, `chrome://gpucrash`) blanks every GPU-backed canvas in the page, including the sprite, terrain and avatar caches no renderer can rebuild on its own. ClaudeVille therefore reloads the page once; the village state comes from the server, so nothing is lost but the camera pose and open panels. It remembers the reload for the tab (`sessionStorage` key `cv-gpu-crash-reload-at`): a second crash within two minutes does not reload again (no reload loop) but drops to the Canvas world and rebuilds its resources in place, and Shift-D's `session:` row reads `GPU process crashed twice in 2 min: Canvas world, no reload`. If the browser blocks session storage, the first crash already does this, with the same row. Some cached art can then stay blank until you reload by hand; repeated crashes point at the driver or GPU, so check `chrome://gpu` and the system log above. A WebGPU device or WebGL2 context lost on its own (the 2D canvases survive) never reloads: the GPU world rebuilds and the World resumes.

## Linux reports an out-of-memory kill

Do not infer the victim from the notification text or virtual-memory size. Match ClaudeVille's current PID to the kernel OOM table and compare resident/anonymous memory:

```bash
curl -fsS http://localhost:4000/api/perf
journalctl -k -b --no-pager | rg -i 'out of memory|oom-kill|killed process'
RUNTIME_PID=12345 # replace with runtime.pid from /api/perf
ps -o pid,ppid,comm,rss,vsz,etime -p "$RUNTIME_PID"
rg '^(Rss|Pss|Pss_Anon|Private_Dirty|Swap):' "/proc/$RUNTIME_PID/smaps_rollup"
```

`/api/perf.runtime.memory.rss` covers the Node server. Browser canvas, decoded-image, compositor, and GPU allocations belong to the browser process and must be recorded separately with `window.__claudeVillePerf.canvasBudget()` and the browser task manager. A kernel table showing another process with materially larger anonymous RSS is evidence against attributing the system OOM to ClaudeVille.

## Sound does not come back

Sound is off by default and browsers only start audio after a click or key press, so first read the sound note in the top bar (`#topbarSoundToggle`). Its tooltip and `data-sound-state` name the state; the chevron beside it (`#topbarSoundMenu`) opens the SOUND popover, whose now line says what is happening.

| State | What it means | What to do |
| --- | --- | --- |
| `off` | The preset is *Off*. | Click the note (it turns the last preset back on) or press `M`. A profile's very first click on the note opens the presets instead; pick one. |
| `armed` | Sound is on but not started: the browser is waiting for a gesture, or the page is away. The tooltip says `Sound not started — click anywhere to start it`, the popover `Waiting for a click — browsers start sound on your first click`, and the note's toggle state reads *mixed*, never *on*. After a reload the first needs-you notice of the page also says `Sound is on but waiting for a click.` with a `START SOUND` button. | Click `START SOUND`, the note, or press `M`; any click or key press on the page also starts it. A context the browser suspends later (an audio device change, an OS interruption) reads `armed` at once and the next click starts it again. To skip the click after every reload, allow autoplay for the page (below). |
| `hushed` | `HUSH FOR 1 HOUR` or SET *Quiet hours* is active; sound drops to Signals only (quiet hours also a little softer) until the time the tooltip names. | `RESUME NOW` in the popover, the *Hush* row in SET, or change *Quiet hours*. |
| `playing` | Sound is running. | If it still seems silent, see below. |

`M` works anywhere except in a text field or while a modal is open. The tooltip `Sound unavailable in this browser` means the browser has no Web Audio.

### Sound stays armed after a reload

Browsers start audio only after a click or key press on the page, and a reload (a release, a browser restart, the automatic reload after a GPU reset) forgets the last one. ClaudeVille never probes for permission by building an audio context; it starts sound at boot only when the browser says it may:

- **Firefox:** click the permissions icon in the address bar on `http://localhost:4000`, set *Autoplay* to *Allow Audio and Video*, and reload. Firefox reports the site's policy (`navigator.getAutoplayPolicy`), so a stored-on preset starts by itself.
- **Chrome / Edge:** the site's *Sound* setting does not lift the gesture rule for Web Audio, and Chrome does not report the policy, so sound waits for a click: the first needs-you notice carries `START SOUND`. A Chrome started with `--autoplay-policy=no-user-gesture-required` (a dedicated profile for a wall display, say) still needs that one click, because the page cannot tell.

In the console readout below, `autoplayAllowed: true` means the browser allows sound at boot here.

Silent or quiet on purpose while `playing`:

- **Signals** plays only when an agent needs you, errors or hits a limit, plus one soft wooden knock when a turn of two minutes or more finishes (at most one a minute and 12 an hour; past that it is captioned); between them it is silent, and other events are captioned instead. The Town band plays the same knock over the music.
- **A softer needs-you call** (one pair of strikes instead of two) means you count as present: the window is focused and you touched it in the last 10 s, or you answered that session's prompt or typed a new turn in its terminal in the last 90 s. Other sessions still ring in full voice.
- **Town band** is continuous music with a breath of about 1.4 s between pieces; after 30 s with nobody working only the tune and the bass play. The popover's now line names the piece and its players (`Now · <title> · <lead> & <counter>`), or `Now · between tunes`.
- **Volume** is kept per preset: each preset has one Volume slider, in the popover and in SET; step 0 is silent.
- **A lost feed** rings the link-lost cue once and pauses reminders; stale agents make no sound and no longer move the band's percussion or working band.
- **A blurred window** (ClaudeVille visible, another app focused) follows SET *In the background*: *Keep playing* (default) lowers the Town band 3 dB, restored on focus; *Signals only* pauses as a hidden tab does.

A hidden tab pauses in place and suspends the audio context; needs-you, error and limit calls still wake it to ring. Showing the tab again resumes the same piece within about a second (after more than 10 minutes away, or across day and night, the band restarts instead). If it stays `armed` after returning, the browser refused to resume without a new gesture: click the note or press `M`.

For a readout, open the browser console. `window.__claudevilleAudio` exists once the sound controller is built, at most about 4 seconds after page load; before that it is `undefined`.

```js
const a = window.__claudevilleAudio?.();
a && { enabled: a.enabled, available: a.available, contextState: a.contextState, running: a.running,
  soundState: a.soundState, preset: a.preset, mode: a.mode, storedMode: a.storedMode, nowLine: a.nowLine,
  userActivated: a.userActivated, autoplayAllowed: a.autoplayAllowed, terminalPresent: a.terminalPresent, paused: a.paused, blurred: a.blurred, background: a.background,
  quietMix: a.quietMix, hushedUntil: a.hushedUntil, quietActive: a.quietActive, volumeStep: a.volumeStep,
  nowPlaying: a.nowPlaying, section: a.section, link: a.link };
```

- `contextState` other than `running` with `enabled: true`: the context is waiting for a gesture (`userActivated: false` and `autoplayAllowed: false`) or the page is away (`paused: true` while hidden).
- `terminalPresent`: the sessions whose next needs-you call rings softer because you just answered in their terminal.
- `mode: 'signals'` while `storedMode` is `bgm`: a hush (`hushedUntil`) or quiet hours (`quietActive`) are in force.
- `quietMix: { active: true, preset: 'bgm' }`: the blurred-window quiet mix is lowering the Town band.
- `volumeStep`: the current preset's stored step (0 is silent).
- The rest of the readout is the playing director's `snapshot()`. In Town band: `nowPlaying` (the piece, its `title`, its `lead` and `counter` instruments; `null` between tunes), `section` (the working band applied, requested and pending, with its counts), `voice` and `percussion`. In Signals: `link` (the feed's health) and `audible.waiting`.
- The returned object also carries handles: `a.setPreset('townBand')`, `a.resumeFromHush()`, `a.testCall('summons')` (the needs-you bell at the current volume, only while sound plays; SET → SOUND → *Hear the calls* plays the needs-you, error and limit bells the same way), `a.start()` (what `START SOUND` does), and `a.meters({ enable: true })` for loudness readings. They go through the same controller as the UI; a browser that has not seen a click on the page may still refuse to start the context.

## Browser console errors after editing

Browser modules run directly. Check the first failing import or syntax error in DevTools. From the root, `npm run validate:quick` includes syntax checks and `npm run test:unit`. For a narrower check, run the relevant command below.

```bash
npm run check:server
npm run check:adapters
npm run check:services
npm run check:frontend-syntax
npm run check:scripts
```

## Sprite validation scripts fail with missing packages

Sprite validation and visual QA use development dependencies. If `npm run sprites:validate`, `npm run verify:render`, `npm run visual:capture`, or `npm run visual:gate` fails with `ERR_MODULE_NOT_FOUND`, run `npm ci --ignore-scripts` from the repository root.

If installing dependencies is out of scope, fall back to:

- Inspect `claudeville/assets/sprites/manifest.yaml` and `AssetManager._pathFor()`.
- Use `file` on touched PNGs to confirm dimensions and file type.
- Check for checkerboard placeholders in the browser, which indicate a missing/invalid sprite path.

`AssetManager` reads canonical palettes directly from `manifest.palettes` in `claudeville/assets/sprites/manifest.yaml`. Bump `style.assetVersion` only when PNG bytes change. Manifest-only edits keep the existing version.

## Harbor ships stay docked, leave unexpectedly, or say "seen by"

A ship is one commit, moored in its repository's anchorage (`repoRoot`: the main worktree, shared by every linked worktree and subdirectory session). It departs in one of two ways:

1. **Containment** (primary). Git enrichment notices that a commit left the unpushed list and a remote-tracking ref now contains it, or the default branch carries its work under another sha (a pull request squash- or rebase-merged), and sends its sha in a push's `landedShas`. Every ship with that sha departs, whichever branch or checkout pushed it.
2. **Lane push.** An observed successful push with a branch departs that `(repoRoot, branch)` lane's ships committed at or before it.

A docked ship whose commit no session reports any more (its session left, or the scan stopped listing it with no departure the page saw) fades out on the next update, as it would be absent after a reload; it docks again if the report returns.

Ships that never left after you merged a worktree branch locally and pushed `main` from the main checkout were a known fault before the harbor refinement: the push matched only ships with the same cwd. Containment now sails them. A ship that still stays docked usually means its sha is not on any remote-tracking ref yet (no `git fetch` since a push made elsewhere, or the push failed), or git enrichment is disabled (`CLAUDEVILLE_DISABLE_GIT_ENRICHMENT=1`). A squash merge counts as landed when, at some commit on the default branch's first-parent line since the branch forked (its tip included), every file the branch changed read exactly as on the branch tip; later default-branch edits to those files do not undo it. A release squash that changed the branch's files on the way in never matched, so its commits stay docked. Check `/api/sessions` for a `git-upstream-transition` push carrying the sha in `landedShas`.

Expected behaviour that can look wrong:

- A `git push` with no visible branch departs only branch-less ships of the checkout it ran in; it never empties the harbor. A `--tags` push or a `--delete` push sails nothing.
- An amend, a rebase or a reset that drops unpushed commits sends a `rewritten` event: the old ship fades out quietly (or takes the new sha), with no departure.
- A rejected, failed or cancelled push plays its boomerang once and is not replayed on later updates; the sidebar keeps `push failed 2m · reason` until the lane's next successful push.
- A commit that fails (pre-commit hook, `nothing to commit`, a failed exit) makes no ship. Gemini, Grok, Kimi v1 and OMP record no command outcomes, so their git events carry no `success` and a lower `confidence` (0.85).
- **"seen by <agent>"** on the fleet card means a repository scan found the commit while that agent's session was open (`attribution: 'scanned'`): the agent saw it, nothing proves it made it. The card also names the git author and any `Co-Authored-By` trailers when the scan read them. `by <agent>` means the session ran the commit itself.

The rules and their rationale: [design decisions](design-decisions.md#the-harbor-keys-on-the-repository-departs-by-containment-and-colours-by-repo); the extraction rules: [adapter contract](../claudeville/adapters/README.md#git-event-extraction).

## Agent display name keeps changing

Generated villager names are deterministic candidates from `Agent.generateNameForLang` (`claudeville/src/domain/entities/Agent.js`), with the assigned name saved synchronously per identity at `claudeville.generatedAgentName.v2:<identityKey>` and loaded lazily by `claudeville/src/application/GeneratedNameStore.js` for `AgentManager`. The legacy `claudeville.generatedAgentNames.v1` array migrates once, preserving saved names; its record is removed only after successful migration. New names use constant-size writes independent of historical identity count. Restricted or quota-limited storage keeps in-memory naming, and failed migration leaves legacy names recoverable. Provider/team names remain explicit: the manager does not rename an agent whose `_customName` is set.

If you renamed an agent in code and the rename was overwritten, check that the constructor received `name` and `_customName` is true on that instance.

## Server starts but the page fails to load static assets

Check the request path against `CLIENT_STATIC_FILES` and `CLIENT_STATIC_DIRECTORIES` in `claudeville/server/httpStatic.js`. Missing files and paths outside the client allowlist return `404`, including server sources. A path or resolved symlink escaping the static root returns `403`. The shell is available at `/`, `/m/` and `/strip/`.

## Required runtime on Linux and macOS

`package.json` declares `"node": ">=22.13.0"` and CI tests that exact version alongside the latest Node 22, 24, and 26 releases. Node 22.13.0 provides `node:sqlite` without a flag and detects `.js` ES module syntax for the browser module checks and unit tests.

The adapters target POSIX path conventions and have no `process.platform === 'win32'` branches. Linux and macOS are tested. Windows path normalization is not implemented today.

## Checkerboard placeholders in World mode

A checkerboard pattern means `AssetManager` could not load a sprite and fell back to the placeholder.

Common causes:

1. **Missing PNG** - the manifest references an ID with no file on disk.
2. **Wrong path** - the manifest ID does not map to the path `AssetManager._pathFor()` expects.
3. **Stale cache** - the browser cached an old 404 response. Hard-refresh and check the requested URL. Bump `style.assetVersion` only if PNG bytes changed.
4. **Orphan PNG** - a file exists but has no manifest entry.

Diagnosis:

```bash
npm run sprites:validate
file claudeville/assets/sprites/path/to/suspect.png
```

Inspect `manifest.yaml`, `AssetManager._pathFor()`, and the browser devtools Network tab for 404s.

## "Empty array of providers" but `~/.claude/` exists

The Claude adapter checks whether its home exists. If `~/.claude/` is present but empty, the Claude adapter still registers, and `/api/providers` will list it. An empty Claude home supplies no Claude transcripts. Other providers, pushed sessions and synthetic Repo Watch records can still populate `/api/sessions`. Run Claude Code and check for a Claude session specifically.
