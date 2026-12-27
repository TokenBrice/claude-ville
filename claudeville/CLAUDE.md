# ClaudeVille Agent Notes

## Scope and Shape

Work from the repository root. This shared checkout may be edited by multiple agents: run `git status --short` before changes, preserve unrelated edits, and follow the root [`AGENTS.md`](../AGENTS.md).

ClaudeVille uses static HTML/CSS, vanilla ES modules and Node `>=22.13.0` built-ins. There is no build step or runtime dependency. Run `npm run dev` from the root. One `index.html` serves desktop `/` (1280px minimum), mobile `/m/` (`data-cv-profile="mobile"`, `css/mobile.css`, `m.webmanifest`, Canvas by default) and the compact desktop strip `/strip/` (`data-cv-profile="strip"`, `css/strip.css`, `strip.webmanifest`).

## Server

`server.js` binds `127.0.0.1:4000`, checks local Host and same-origin requests, wires the modules under `claudeville/server/` and dispatches the [local API](../docs/local-api.md).

| Owner | Responsibilities |
| --- | --- |
| `server.js` | GET `/api/sessions`, `/api/session-detail`, `/api/teams`, `/api/tasks`, `/api/usage`, `/api/spend` and `/api/weather`, plus POST `/api/session-details`. The UI leaves `/api/tasks` to external clients. |
| `httpStatic.js` | GET `/api/changelog`, static allowlists, compression and HTTP helpers. Only the shell, manifests, icons and client roots `src/`, `css/`, `assets/` and `vendor/` are public. Keep server sources and this file private. |
| `watchManager.js` | GET `/api/providers` at boot, adapter watch paths, scan scheduling, client snapshots and broadcast sequencing. |
| `broadcastState.js` | Full frames, keyed state, JSON Patch and delta size limits. |
| `wsTransport.js` | `/ws` upgrades, framing, heartbeat and recovery after backpressure. |
| `perfRoutes.js` | GET `/api/perf` diagnostics and runtime sampling. |
| `hobotnicaBridge.js` | POST `/api/ingest/hook`, `/api/ingest/hobotnica` and `/api/focus`, plus outbound `focus-external`. The [Hobotnica routes](../docs/local-api.md#hobotnica-bridge) require the bridge token. |
| `portraitRoutes.js` | GET or HEAD `/api/portrait` and `/api/portrait/status`. |
| `illuminatorRoutes.js` | GET `/api/illuminator/status` and `/api/illuminator/plates`, GET or HEAD `/api/illuminator/plate`, POST `/api/illuminator/config`, `/api/illuminator/generate` and `/api/illuminator/delete`. |

`services/villageWeather.js` fetches the timezone city’s Open-Meteo forecast at most hourly when a live browser opts in. See [the weather API contract](../docs/local-api.md#village-weather).

`services/spendJournal.js` runs the browser's `SpendLedger` over every session collection and keeps 14 days in `~/.claudeville/spend.json` (`CLAUDEVILLE_SPEND_DIR` moves it). It answers GET `/api/spend`. See [daily spend](../docs/local-api.md#daily-spend).

Client session collection runs through `collectSessionsForClients()`, which folds residents from `services/sessionResidency.js` into the live list: unresolved `tool_pending` calls and open questions, finished leads until they are answered or their Hobotnica/T3 Code thread is settled, and leads silent mid-turn for up to five minutes. Finished subagents and headless runs get only the browser’s 90-second data grace after roster removal. See [“A finished lead is your move”](../docs/design-decisions.md#a-finished-lead-is-your-move-not-idle). `watchManager.js` passes `ACTIVE_THRESHOLD_MS` (two minutes) to ordinary discovery. Process evidence and active push-only sessions can outlive that window. Retention does not widen the watch topology.

Explicit `sessionEndedAt` evidence (OMP `session_exit`, or an opt-in Claude `SessionEnd` hook) bypasses roster-absence grace and removes village presence immediately via the existing gate departure. A completed turn is not a session end; a resumed session clears the marker and arrives normally.

`server/watchManager.js` debounces file-watch broadcasts by 100 ms with a 250 ms maximum wait. Its two-second scheduler checks for changes and reconciles watch topology every 30 seconds. Broadcasts skip work without clients, but that reconciliation then still collects sessions once, so finished leads and daily spend are kept while no page is open. The client fallback poll (`src/config/constants.js`) and session-list cache TTL (`adapters/index.js`) are both two seconds. Never lower the poll below half the TTL. `server/wsTransport.js` sends a protocol heartbeat every 30 seconds. `WebSocketClient.js` sends a JSON ping every 20 seconds and marks the link stale after 10 seconds of silence following a ping.

WebSocket updates use the keyed v2 delta contract only after `{ type: 'hello', deltas: true, deltaVersion: 2 }`; cached tabs with an older hello receive full updates. Full snapshots and REST retain activity-ordered `sessions` arrays. Keyed baselines separate session identity from activity order; guards, full-update fallbacks, and canonical resync sequencing are documented in [`docs/design-decisions.md#hand-written-websocket-framing`](../docs/design-decisions.md#hand-written-websocket-framing).

Hook reception and expiry are overlay-only dirtiness. The first quiet overlay flushes immediately; subsequent ordinary overlays coalesce inside a 250 ms window that stretches up to 750 ms under heavy roster or scan load. Hooks entering or clearing approval (or other urgent transitions) flush immediately, superseding any delayed broadcast. The overlay path refolds cached observations independently of transcript backoff, without invalidating adapters, reading transcripts or renewing freshness. `/api/sessions` also applies hooks immediately while serving a stale snapshot during backoff; the pending scan generation, `scanning` state, and deadline remain unchanged. Filesystem changes and the 30-second reconciliation continue through the coordinated provider scheduler.

Hook ingestion payload schema and opt-in Claude Code dogfood instructions: see [`docs/troubleshooting.md#permission-prompts-are-inferred-or-arrive-late`](../docs/troubleshooting.md#permission-prompts-are-inferred-or-arrive-late).

## Provider Adapters

Adapters are read-only inputs registered by `adapters/index.js`. Availability is automatic, empty output is not necessarily an error, and adapter failures may use short stale caches. The normalized contract, provider source paths, watch behavior, token semantics, and per-provider fixtures live in [`adapters/README.md`](adapters/README.md).

## Model Registry

`src/config/models.json` is the source of truth for model identity, pricing, context window, and mood. `npm run models:generate` emits `models.generated.js` for the browser and Node. Make registry changes in `models.json`. Rendering policy stays in `src/presentation/shared/ModelVisualIdentity.js`, keyed by `modelClass`. Use `npm run models:resolve -- <provider> <model>` to inspect a match and [`.claude/skills/add-model/SKILL.md`](../.claude/skills/add-model/SKILL.md) for the contributor workflow.

## Frontend Ownership

`src/presentation/App.js` owns startup. It builds the domain (`World` plus `BUILDING_DEFS`), infrastructure (data source, WebSocket client, Chronicle store and its services), UI chrome (Toast, TopBar, Sidebar), and application services (`AgentManager`, `ModeManager`, notifications, mood). It then reads `/api/providers` and the first session snapshot (WebSocket `init`, REST as the fallback) while sprite metadata, the terrain artifact candidate, the World renderer module, and the Dashboard module load concurrently; resident character sprites load once the snapshot names them, and the renderer mounts when assets and module are both ready. `index.html` modulepreloads the dynamic boot roots `IsometricRenderer.js`, `GpuWorldRendererWebGPU.js`, and `vendor/js-yaml.min.js`; this starts fetching earlier without changing execution or backend selection. Terrain artifacts are validated against settled first-frame inputs under the bounded initial-boot contract in the World README. The Activity Panel loads on the first selection, and `TopBar` builds the sound controller in the first idle slot without creating an `AudioContext`. UI and documentation copy are English-only. Mode-specific behavior belongs with its nearest owner:

- [World renderer and selection lifecycle](src/presentation/character-mode/README.md)
- [Dashboard cards, lifecycle, and detail polling](src/presentation/dashboard-mode/README.md)
- [Shared chrome, Activity Panel, selection, detail cache, and sound](src/presentation/shared/README.md) (`AmbientAudioController.js` and `shared/audio/`: presets Off · Signals · Town band · Town band only; the local probe is documented in [`scripts/audio/README.md`](../scripts/audio/README.md))

`WebSocketClient` patches escaped session IDs and preserves untouched session-object identity. Session-only deltas normalize changed residents; every message still re-evaluates untouched residents' clock-derived status, activity-age buckets, and verified git outcomes (including activation, expiry eligibility, and fallback timestamps). Status or age-bucket transitions use full upserts to preserve status-derived tools and retained dialogue; unchanged residents only refresh `activityAgeMs` and `lastActive`. Shared Git, team, collision or wholesale changes use full ingestion. A usage patch sets `usageChanged` separately and publishes usage without forcing full roster ingestion. Invalid v2 baselines, patches, or unresolved IDs request one outstanding resync until a full snapshot arrives; an unanswered resync is re-sent once after 10 s, then the socket reconnects (VB-8). A delta without `deltaVersion: 2` instead sends one `{ type: 'hello', deltas: false }` without resync; reconnect negotiates capability again.

`IsometricRenderer.js` coordinates the World. `WorldFrameRenderer.js` draws the frame, `WorldBackendController.js` manages backend selection and recovery (WebGPU, WebGL2, then Canvas), `WorldLightSources.js` collects lights and `CrowdStepper.js` handles crowd movement and gate traffic. `BuildingSprite.js` delegates landmark details to `buildings/*Painters.js`. `AgentSprite.js` uses `AgentMotionController.js` for movement, `AgentDrawPhases.js` for drawing and `CodexEquipmentRenderer.js` for Codex equipment.

`Camera.js` keeps resting zooms on the [backing-pixel ladder](../docs/README.md#choosing-your-zoom). Moving bodies use the backing-pixel grid and GPU camera flights use fat pixels. `SpriteRenderer.js` disables smoothing for shared sprite blits. `BuildingSprite.js` also blits directly for slices and cached layers. Use `EffectStamps.js` and `PixelShapes.js` for overlay marks, `src/config/artPalette.js` for world colours, `src/config/theme.js` for status hues and `GradeEvaluator.js` for the time/weather grade. Follow the [motion budget](../docs/motion-budget.md).

The World's explicit operator instruments — READ (hold `B`), the `A` attention frame and the World dock's `FREE | AUTO | AMBIENT` camera control — plus the frontier contracts (observation certainty, action strips, effect receipts, the shape grammar, Ambient ownership), the aesthetic contracts (master palette, one grade evaluator, one pixel grid, effect language, type grid and label tiers) and the Waking Isle contracts V1–V9 are documented in [the World mode README](src/presentation/character-mode/README.md). Their pure models (`ObservationCertainty`, `BuildingPanelModel`, `BuildingInstrumentModel`, `WorkWaterfallModel`, `AttentionFraming`, `GradeEvaluator`) are the single derivation of each fact; do not re-derive those fields inside components.

Selecting any landmark opens its Building Sheet in the activity panel. `shared/BuildingPanelModel.js` builds the roster and metrics and `shared/BuildingPanelRenderer.js` renders the interactive sheet. The World keeps the building exterior at every zoom. `OpenFront.js` depth-sorts the Forge and Tavern arches, `RoomGlass.js` lights window panes and `ApertureLights.js` defines exterior light pools. The optional `InspectionGlass.js` lens reveals local work labels while you hold `G`.

Villager status has one derivation: `resolveAgentStatus` in `src/domain/services/StatusResolver.js`, over the `AgentStatus` value object. The server payload's `turnState`, `waitReason`, `apiError` and `rateLimit` (plus git events) resolve by precedence: approval and question (`tool_pending` with a `waitReason`, or an open question on a turn that has not closed) → rate limit while the session has live work — `working` or a merely running `tool_pending` (`rateLimit.enforced`) → errored (a provider API error that closed a turn, or a git failure within 60 s unless superseded by a later success) → turn state (a closed turn is COMPLETED unless its own background crew still works; `working` and a merely running `tool_pending` are WORKING). Sessions whose adapter derived no turn state fall back to the activity base (active under 30 s → WORKING, under 2 min → WAITING, then IDLE) plus the question heuristics. Components render the resolved status; they never re-derive it.

## Sprite Generation

`assets/sprites/manifest.yaml` is the sprite source of truth: every runtime sprite must have a manifest entry, every PNG must live at its manifest-implied path, character `generationSize` is distinct from the 92px engine cell, palette mirrors must remain identical, and `style.assetVersion` changes only when PNG bytes change. Action strips live in separate PNGs beside the base sheet. Named groups include `read`, `strike`, `drink` and `run`. The 46 characters have 138 reactive portraits (default, alert and celebrate). All 46 profiles have six-frame `run` groups (46/46) and 14 named action-strip groups (55 rows, 5060 px tall). Use the documented per-group generation and assembly workflows without widening the base sheet. Follow [`scripts/sprites/generate.md`](../scripts/sprites/generate.md), including its canonical “Add One Character” procedure and validation commands.

## Event Bus

`AgentManager` applies each roster inside `eventBus.runBatch`. Listeners still receive events inline. Only subscribers using `isBatching` and `onBatchEnd` defer work until the outermost batch ends. `AttentionService` coalesces refreshes into one pass. `TabWriteLease` checks expiry on every call, re-reads storage on a fresh claim's first reuse, and revalidates against storage every 16 ms inside the same batch, dropping the cached claim on `holds()`, `renew()`, `release()`, or batch end.

The singleton `src/domain/events/DomainEvent.js` exports `eventBus`. Subscriptions are global with no replay or persistence, and a throwing listener is logged without stopping the others. `src/domain/events/eventNames.js` defines the shared event names. Major families include agent lifecycle/selection/pins, attention, mode, usage/FPS/atmosphere, WebSocket state/messages, building and camera, Chronicle/biography/affinity, audio/sound state, and village/director presentation signals. This list is intentionally partial: search emitters in `src/application/`, `src/presentation/`, and `src/infrastructure/WebSocketClient.js` before changing an event contract.

## Validation and Constraints

Use the canonical change-to-command table in [`AGENTS.md#validation`](../AGENTS.md#validation). For presentation work, automated screenshot and console evidence comes from `npm run verify:render`; visual judgment on the operator-maintained server remains manual.

Keep changes narrow. Do not mutate local CLI session files, introduce a frontend framework, or delete generated app artifacts unless explicitly asked. Re-run `git status --short` before handoff.
