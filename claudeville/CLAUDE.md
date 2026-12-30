# ClaudeVille Runtime Notes

Follow root [`AGENTS.md`](../AGENTS.md) for scope, shared-checkout rules, validation routing, and git hygiene. One `index.html` serves desktop `/` (`>=1280px`), mobile `/m/` (`data-cv-profile="mobile"`, `css/mobile.css`, `m.webmanifest`, Canvas default), and Village Strip `/strip/` (`data-cv-profile="strip"`, `css/strip.css`, `strip.webmanifest`).

## Server

`server.js` binds `127.0.0.1:4000`, checks local `Host` and same-origin requests, wires `claudeville/server/`, and dispatches the [local API](../docs/local-api.md).

| Owner | Responsibilities |
| --- | --- |
| `server.js` | GET `/api/sessions`, `/api/session-detail`, `/api/teams`, `/api/tasks`, `/api/usage`, `/api/spend`, `/api/weather`; POST `/api/session-details`. The UI leaves `/api/tasks` to external clients. |
| `httpStatic.js` | GET `/api/changelog`, static allowlists, compression, HTTP helpers. Public roots: shell, manifests, icons, `src/`, `css/`, `assets/`, `vendor/`. Keep server sources and agent docs private. |
| `watchManager.js`, `watchTopology.js` | GET `/api/providers` at boot, adapter watch paths & filesystem/git watch topology (`watchTopology.js`), scan scheduling, client snapshots, broadcast sequencing. |
| `broadcastState.js` | Full frames, keyed v2 state, JSON Patch, delta size limits. |
| `wsTransport.js` | `/ws` upgrades, framing, 30s heartbeat, backpressure recovery. |
| `perfRoutes.js` | GET `/api/perf` diagnostics and runtime sampling. |
| `hobotnicaBridge.js` | POST `/api/ingest/hook`, `/api/ingest/hobotnica`, `/api/focus`, outbound `focus-external`. [Hobotnica routes](../docs/local-api.md#hobotnica-bridge) require the `0600` bridge token. |
| `portraitRoutes.js` | GET/HEAD `/api/portrait` and `/api/portrait/status`. |
| `illuminatorRoutes.js` | GET `/api/illuminator/{status,plates}`, GET/HEAD `/api/illuminator/plate`, POST `/api/illuminator/{config,generate,delete}`. |

- `services/usageQuota.js` + `services/quota/{channel,claude,codex,glm,antigravity,history}.js`: provider quota polling channels and local history rollups feeding `/api/usage`.
- `services/villageWeather.js`: hourly Open-Meteo forecast for the timezone city on opt-in only ([weather API](../docs/local-api.md#village-weather)).
- `services/spendJournal.js`: runs `SpendLedger` over each collection, persists 14 days in `~/.claudeville/spend.json` (`CLAUDEVILLE_SPEND_DIR` overrides), serves `/api/spend` ([daily spend](../docs/local-api.md#daily-spend)).
- `services/peerSync.js`: opt-in sync from loopback peer ClaudeVille instances (typically over an external SSH local port forward; configured via `~/.claudeville/peers.json`, `CLAUDEVILLE_PEERS_FILE`, or `CLAUDEVILLE_PEERS`). Stamps imported sessions with `host: { id, label, remote: true }`, proxies `/api/session-detail` and `/api/session-details` for remote sessions, merges remote teams/collisions after local residency, and exposes peer health under `/api/perf` ([remote peers](../docs/local-api.md#remote-peers)).
- **Residency (`services/sessionResidency.js`):** `collectSessionsForClients()` retains unresolved `tool_pending`/open questions, finished leads until answered or settled in Hobotnica/T3 Code, and leads silent mid-turn for up to 5 min; finished subagents/headless runs get only the browser's 90s grace ([design rationale](../docs/design-decisions.md#a-finished-lead-is-your-move-not-idle)). Explicit `sessionEndedAt` (OMP `session_exit`, Linux Claude registry exit, or opt-in `SessionEnd` hook) bypasses grace immediately; a resumed session clears it.
- **Timing invariants:** `watchManager.js` passes `ACTIVE_THRESHOLD_MS` (2 min), debounces watch broadcasts 100 ms (250 ms max), checks changes every 2 s, and reconciles watch topology every 30 s (collecting once even with no clients to keep finished leads and spend fresh). Client fallback poll (`src/config/constants.js`) and session-list cache TTL (`adapters/index.js`) are both 2 s — never lower poll below half the TTL. `wsTransport.js` sends protocol pings every 30 s; `WebSocketClient.js` pings every 20 s and marks stale after 10 s silence.
- **WebSocket v2 & overlays:** Keyed v2 deltas activate only after `{ type: 'hello', deltas: true, deltaVersion: 2 }` ([framing](../docs/design-decisions.md#hand-written-websocket-framing)). Hook reception/expiry is overlay-only: first quiet overlay flushes immediately, ordinary overlays coalesce (250–750 ms), urgent/approval transitions flush immediately; refolds cached observations without invalidating adapters, reading transcripts, or renewing freshness. Schema & dogfood setup: [`docs/troubleshooting.md`](../docs/troubleshooting.md#permission-prompts-are-inferred-or-arrive-late).

## Provider Adapters & Model Registry

- **Adapters (`adapters/`):** Read-only inputs registered in `adapters/index.js`. Empty output is not an error; failures may serve short stale caches. Contract, source paths, and fixtures: [`adapters/README.md`](adapters/README.md).
- **Models (`src/config/models.json`):** Single source of truth for model identity, pricing, context window, and mood. Run `npm run models:generate` to emit `models.generated.js`. Rendering policy stays in `src/presentation/shared/ModelVisualIdentity.js` keyed by `modelClass`. Workflow: [`.claude/skills/add-model/SKILL.md`](../.claude/skills/add-model/SKILL.md).

## Frontend Ownership

`src/presentation/App.js` owns startup: constructs domain (`World`, `BUILDING_DEFS`), infra (data source, `WebSocketClient`, `ChronicleStore`), chrome (`Toast`, `TopBar`, `Sidebar`), and application services (`AgentManager`, `ModeManager`, notifications, mood), then fetches `/api/providers` + initial snapshot concurrently with sprite metadata, terrain artifact candidate, and renderer modules. Extracted presentation helpers keep non-boot subsystems out of `App.js`: `VillageBootSurfaces.js` (boot/error/retry shell states), `WorldCanvasHost.js` (canvas sizing, reveal bands & GPU-crash recovery), `WorldShellControls.js` (world dock, shortcuts & reserved rects), and `TapestryExport.js` (Chronicle Tapestry export). `ActivityPanel` loads on first selection; `DashboardRenderer` constructs on first Dashboard visit; `TopBar` builds audio in the first idle slot without creating an `AudioContext`. Mode contracts live with their owners:

- [World renderer and selection lifecycle](src/presentation/character-mode/README.md) (plus [zoom ladder](../docs/README.md#choosing-your-zoom) and [motion budget](../docs/motion-budget.md))
- [Dashboard cards, lifecycle, and detail polling](src/presentation/dashboard-mode/README.md)
- [Shared chrome, Activity Panel, selection, detail cache, and sound](src/presentation/shared/README.md) ([audio probe](../scripts/audio/README.md))

**Client wire invariants (`WebSocketClient`):** Session-only deltas preserve untouched session identity while re-evaluating clock-derived status, age buckets, and verified git outcomes. Invalid v2 baselines/patches request one outstanding resync (retried once after 10 s, then reconnect). Deltas missing `deltaVersion: 2` downgrade via `{ type: 'hello', deltas: false }` without resync.

**Pure derivation rule:** Never re-derive world/panel facts inside UI components. Pure models (`ObservationCertainty`, `BuildingPanelModel`, `BuildingInstrumentModel`, `WorkWaterfallModel`, `AttentionFraming`, `GradeEvaluator`, `QuotaModel`) are the single derivation of each fact. Core World split: `IsometricRenderer` (coordinator), `WorldLifecycle`, `WorldFrameRenderer`, `WorldBackendController` (WebGPU → WebGL2 → Canvas), `AgentRosterController`, `FramingSubjects`, `WorldLightSources`, `CrowdStepper`, `BuildingSprite` (+ `buildings/*Painters.js`), `AgentSprite` (+ `AgentMotionController`, `AgentDrawPhases`, `CodexEquipmentRenderer`).

## StatusResolver Precedence

Villager status has **one** derivation: `resolveAgentStatus` in `src/domain/services/StatusResolver.js` over `AgentStatus`. Precedence over `turnState`, `waitReason`, `apiError`, `rateLimit`, and git events:

1. **Approval / question (`WAITING_ON_USER`):** `tool_pending` with a `waitReason`, or an open question on an unclosed turn.
2. **Rate limit (`RATE_LIMITED`):** `rateLimit.enforced` while the session has live work (`working` or running `tool_pending`).
3. **Errored (`ERRORED`):** provider API error closing a turn, or git failure within 60 s unless superseded by a later success.
4. **Turn state:** closed turn → `COMPLETED` (unless own background crew still works); `working` or running `tool_pending` → `WORKING`.
5. **Activity fallback (when adapter reports no `turnState`):** active < 30 s → `WORKING`, < 2 min → `WAITING`, else `IDLE`, plus question heuristics.

Components render the resolved status; never re-derive it.

## Sprites

`assets/sprites/manifest.yaml` is the sprite source of truth: every runtime PNG lives at its manifest-implied path, `generationSize` is distinct from the 92 px engine cell, palettes live in `manifest.palettes`, hand-authored wrist/wait anchors live in `assets/sprites/characters/anchors.json`, and `style.assetVersion` bumps only on PNG byte changes. Follow [`scripts/sprites/generate.md`](../scripts/sprites/generate.md).

## Event Bus

- `src/domain/events/DomainEvent.js` exports singleton `eventBus` (global, no replay/persistence; throwing listeners are logged without stopping others). Shared names live in `src/domain/events/eventNames.js`.
- `AgentManager` wraps each roster apply in `eventBus.runBatch`: listeners still fire inline; only subscribers checking `isBatching` / `onBatchEnd` defer until the outermost batch ends (`AttentionService` coalesces refreshes into one pass).
- `TabWriteLease` checks expiry on every call, re-reads storage on first reuse of a fresh claim, revalidates every 16 ms within a batch, and drops the cached claim on `holds()`, `renew()`, `release()`, or batch end.
- Search emitters across `src/application/`, `src/presentation/`, and `src/infrastructure/WebSocketClient.js` before changing an event contract.
