# Design Decisions

Short decision records for load-bearing constraints in ClaudeVille. Each entry states what was decided, why, the code reference, and what to update if the decision changes.

## Port 4000 is hardcoded

`claudeville/server.js` defines `const PORT = 4000;`. The README, both `CLAUDE.md` files, and `AGENTS.md` reference it as fixed.

The local-first design assumes one user, one machine, one server. A constant avoids port-discovery machinery across docs and local workflows. The server binds `127.0.0.1`, requires a local `Host` and matching browser `Origin`, and serves `/ws` same-origin only (no LAN mode or CORS). Hobotnica bridge ingestion/focus require a private bridge token; Illuminated Chronicle uses a separate Gemini key.

If you change this, update: `claudeville/server.js`, README, both `CLAUDE.md` files, `AGENTS.md`, and `docs/troubleshooting.md`.

## Push ingestion is optional, loopback-only and overlay-only

`POST /api/ingest/hook` accepts normalized lifecycle events from local CLI hooks with local `Host` validation (`requireOrigin: false` since shell hooks lack `Origin`, bounded by `127.0.0.1`), optional `CLAUDEVILLE_INGEST_TOKEN` (`X-ClaudeVille-Ingest-Token`), a 256 KiB cap, and zero body logging.

The hook registry (`adapters/hooks.js`) performs no discovery and holds at most 2,048 sessions in memory. Ordinary signals merge for 10 s and expire after 30 s; unanswered approvals persist as last-observed waits up to 30 min until resolved. Fresh hooks can escalate or refresh transcript state but never suppress transcript-derived `awaiting_input`. Prompt detail is secret-stripped and capped at 200 chars; nothing is persisted. `SessionEnd` retains `sessionEndedAt` separately from `Stop` up to 30 min so ordinary overlay expiry never resurrects ended sessions.

Hook events refold cached observations without invalidating adapters or renewing freshness. `server/watchManager.js` flushes the first quiet overlay immediately, coalesces ordinary overlays inside 250–750 ms, and flushes approval/urgent transitions immediately; transcript scanning uses a separate scheduler (3× previous scan duration, 250 ms–15 s). ClaudeVille never writes provider configs and has no UI approve action (approval stays in the terminal); OTLP ingestion is out of scope.

If you change this, update: `claudeville/server/hobotnicaBridge.js`, `claudeville/server/watchManager.js`, `claudeville/adapters/hooks.js`, `claudeville/adapters/index.js`, `claudeville/CLAUDE.md`, `docs/troubleshooting.md`, and the hook overlay/security tests.

## Authenticated Hobotnica bridge

Local telemetry can mutate a live roster and focus tabs, so `server/hobotnicaBridge.js` requires a private token file even on loopback; the same token authenticates outbound focus to the cockpit endpoint (browser sends IDs only). `adapters/hobotnicaPush.js` isolates instances/boots, assembles snapshots before publish, and ages out silent senders. Keep changes aligned with the [bridge contract](local-api.md#hobotnica-bridge).

## Illuminated Chronicle is an opt-in BYOK studio

Generation sends a compiled prompt and local image references to Gemini. To avoid using another CLI's account, `services/illuminatorService.js` accepts only `CLAUDEVILLE_GEMINI_API_KEY` or the private local key file; configuring a key alone sends nothing. `server/illuminatorRoutes.js` validates through `ChronicleStoryCompiler.js` (omitted `detailMode` defaults to `symbolic`). Keep the [six routes](local-api.md#chronicle-illuminator-opt-in-local-byok), compiler, and local plate storage in sync.

## Dependency-free runtime, no build step

`package.json` declares no runtime `dependencies`. The server uses only Node built-ins (including `node:sqlite` in read-only mode); the frontend is plain HTML, CSS, and ES modules served as-is.

This keeps `npm run dev` clone-and-run on Node `>=22.13.0` with no bundler, transpiler, TypeScript, JSX, or install step. `devDependencies` (`js-yaml`, `pngjs`, `playwright`) are strictly for dev validation, sprite tooling, and smokes.

If you change this, update: `claudeville/CLAUDE.md` (runtime/development dependency split), `docs/troubleshooting.md` (syntax-check and sprite-tool guidance), and add the relevant install/build steps to README.

## Vanilla ES modules in the browser

The frontend uses `<script type="module">` and relative `import`s with no bundler, JSX, path aliases, or automatic vendoring. Any needed third-party code must be vendored as a single ES module under `claudeville/src/` and imported relatively.

If you change this, update: `claudeville/CLAUDE.md` and the boot path described in `src/presentation/App.js`.

## Static text compression preserves byte validators

`claudeville/server/httpStatic.js` gzip-compresses CSS, JS, MJS, JSON, HTML, YAML/YML (`text/yaml; charset=utf-8`), SVG, and webmanifest (`application/manifest+json; charset=utf-8`) when accepted; PNGs stay uncompressed. Identity and gzip strong ETags are distinct, compressible responses send `Vary: Accept-Encoding`, versioned sprite/font URLs keep immutable caching, and dynamic JSON (`gzipResponse`) skips gzip below 1,024 bytes when `identity` is acceptable.

If this changes, update: `server/httpStatic.js` MIME/compression handling, static serving tests, and browser asset-cache troubleshooting.

## Read-only adapter contract

Provider session files (`~/.claude/`, `~/.codex/sessions/`, `~/.gemini/antigravity-cli/`, `~/.gemini/tmp/`, `~/.grok/sessions/`, `~/.kimi-code/`, `~/.local/share/opencode/opencode.db`, `~/.omp/agent/sessions/`, `~/.local/state/deepseek-cc-mcp/`, `~/.local/state/glm-cc-mcp/`, `~/.local/state/glm-acp-agent/sessions/`) are owned by upstream CLIs. Adapters open them strictly read-only (`node:sqlite` read-only for OpenCode, T3 Code, and Hobotnica) so ClaudeVille is never a second writer racing with concurrent CLI appends.

If you change this, update: every adapter under `claudeville/adapters/`, `claudeville/CLAUDE.md`, and add a clear ownership story in README.

## Claude quota uses the authenticated Anthropic API

`claudeville/services/usageQuota.js` builds `claudeQuota` via `createQuotaChannel`, polling `GET https://api.anthropic.com/api/oauth/usage` with the OAuth token every 5 min (5 s timeout, 256 KiB cap) without ever writing or refreshing provider credentials. HTTP 401/403 clears the snapshot immediately; 429 keeps the last success and backs off 10 min (or `Retry-After`, max 30 min); other failures age out after 30 min (`quotaAvailable: false`, windows null). Credential fingerprint changes reset the channel.

This keeps quota telemetry useful without making local operation depend on remote availability or letting stale snapshots look current.

If you change this, update: `claudeville/services/usageQuota.js`, the local-only/proxy descriptions in `README.md` and `claudeville/CLAUDE.md`, the quota troubleshooting note in `docs/troubleshooting.md`, and this entry plus the loopback claim in the `Port 4000 is hardcoded` entry.

## Village weather uses an hourly forecast only on opt-in

**Modeled** follows the authored local-date timeline. **Idyllic** holds perpetual clear, dry, frostless weather (`cloudCover: 0.10`, zero precipitation/fog, `freezing: false`) while keeping solar shift, moon, lunar tides, eclipses, Lantern Night, aurora, and foliage active offline. **Real sky** opts into the local [weather API](local-api.md#village-weather): at most one Open-Meteo request per hour across tabs (5 s timeout, 64 KiB cap, redirects disabled, in-memory only), sending only coarse city coordinates and falling back to Modeled on missing city/hours or > 3 h age ([Open-Meteo terms](https://open-meteo.com/en/terms), [licence](https://open-meteo.com/en/licence), [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/)).

Real sky uses WMO snow codes and positive hourly snowfall for snow in any month (Modeled uses Dec–Feb); melt, rare effects, and history outside the forecast follow authored rules. Simulations use Modeled and QA overrides win; weather never reads session state.

## 2-second polling on top of `fs.watch`

`claudeville/server/watchManager.js` debounces file-watch broadcasts at 100 ms (250 ms max wait), polls every 2 s, and reconciles watch topology every 30 s. `broadcastUpdate` skips work with no clients and suppresses unchanged state, while the 30 s reconciliation still collects once without broadcasting so overnight finished leads and spend are tracked. `server/wsTransport.js` runs heartbeats independently. Because `fs.watch` drops or coalesces events across filesystems, 2 s polling is the minimal live backstop.

If you change this, update: `claudeville/CLAUDE.md` and `docs/troubleshooting.md`.

## `ACTIVE_THRESHOLD_MS` is 2 minutes

`claudeville/server/watchManager.js` passes `ACTIVE_THRESHOLD_MS` (120,000 ms) to ordinary session discovery; verified process presence, retained unresolved tools, and push-only sessions can hold older entries in `/api/sessions` ([discovery and retention](troubleshooting.md#providers-detected-but-apisessions-is-empty)). Two minutes balances live responsiveness against upstream CLI pauses without filling the village with stale logs.

If you change this, update: `docs/troubleshooting.md` (the empty-sessions diagnosis).

## Static pricing estimates

Runtime cost estimation is static and driven by one canonical registry: `claudeville/src/config/models.json` compiled via `scripts/models/generate.mjs` into `claudeville/src/config/models.generated.js` (imported by the browser and loaded synchronously by Node via `require()`, checked by `npm run models:check`). The dashboard has no billing API key; static estimates answer "is this run getting expensive?" without external dependencies.

Policy rules:
- **Upper-bound standard rates:** Static estimates use standard/peak published per-MTok rates rather than modelling off-peak clocks, introductory promo windows, service-tier discounts, or Codex >272K multipliers. Legacy slugs remain resolvable so historical cost ledgers stay valid.
- **Alias normalization & newer unknown versions:** Dots and underscores normalize to hyphens and bare decimal aliases match on word boundaries. A model newer than its matched row keeps its matched body, flags `unknownModel` ("default rate"), and prices at the newest versioned row of its family rather than falling back to legacy rates.
- **Provider-specific pricing nuances:** `adapters/sessionPresentation.js` prices Claude 1-hour cache writes at 2× input and remaining writes at the 5-minute rate. `adapters/claude.js` applies Haiku 5.5's 5× long-context multiplier across the whole request above 100,000 prompt tokens (input + cache reads + cache writes), replacing earlier estimates for the same message on threshold crossing. Antigravity (`agy`) splits reasoning effort from the model slug and prices thinking inside output (`reasoningInOutput: true`); orchestrator planning turns use their planner's rate as an upper bound.
- **Context windows:** `contextWindowForModel` infers the model's vendor family before falling back to a hosting harness's provider default (preventing cross-provider runs from inheriting the host's window). All adapters consult `contextWindowForModel`, while live Codex rollouts override with their observed `model_context_window`.

If model data changes, update `claudeville/src/config/models.json`, regenerate `models.generated.js` with `npm run models:generate`, and validate `agent.cost`, Activity Panel rendering, and `/api/sessions`.

## Cache token normalization

Adapters normalize provider-specific cache counters into `cacheRead` and `cacheCreate` (plus `cacheCreate1h` for Claude 1-hour writes):
- `claude.js`: per-message deltas on `cache_read_input_tokens`, `cache_creation_input_tokens`, and `cache_creation.ephemeral_1h_input_tokens`.
- `codex.js`: `cached_input_tokens` / `cache_read_input_tokens` / `cacheReadInputTokens`, plus creation equivalents.
- `gemini.js`: `cachedContentTokenCount` / `cached` and `cache_write` / `cache_creation_input_tokens`; usage status is `partial`, `observed`, or `unavailable`.
- `kimi.js` / `opencode.js`: legacy status, `usage.record`, and SQLite totals normalized into the same fields.

If a provider format changes, update only the relevant adapter. The frontend keeps using the normalized shape.

## English-only documentation and UI

Use English for UI copy, documentation, comments, and agent-facing text as specified in root contributor instructions.

If you change this, update: `claudeville/CLAUDE.md`, root `AGENTS.md`/`CLAUDE.md`, and `docs/README.md`.

## Hand-written WebSocket framing

`claudeville/server/wsTransport.js` implements RFC 6455 directly (`handleWebSocketUpgrade`, `handleWebSocketFrame`, `createWebSocketFrame`) to satisfy the zero-runtime-dependency rule: validates local Host/Origin, version, key, masked unfragmented client frames, and zero RSV extensions.

Delta protocol v2 (`{ type: 'hello', deltas: true, deltaVersion: 2 }`) sends RFC 6902 patches targeting `sessionsById`, `sessionOrder`, git tables, `collisions`, `teams`, and `usage`. Arrays with unique keys (`sessionOrder`, `lastResults`) diff by key (`SV-5`) rather than index shifting; `server/broadcastState.js` may replace busy subtrees to shrink patches. Patches must stay within 4,000 ops, half full-state bytes (clamped 64 KiB–1 MiB), and strictly smaller than full state; `watchManager.js` falls back to full frames on invalid IDs, scan transitions, and 2-minute periodic baselines ([WebSocket messages](local-api.md#websocket-messages)).

Sequence gaps trigger resync (`init` to requester, full `update` to peers). A resync within 5 s of the last fresh collect reuses that canonical snapshot (`SV-3`, below the client's 10 s retry watchdog). An empty/unavailable collect never overwrites a known non-empty roster (marks scanning/stale); failed init/resync sends the retained scanning baseline or `snapshot-error` (`VB-8`). Full frames carry `server: { version, bootId }` (`EN-4`) so long-lived tabs detect restarts/upgrades.

If you change this, audit close handling, masking, and the 64-bit length path before swapping in a library.

## Multi-agent shared checkout

The repo supports parallel agent edits under root `AGENTS.md`/`CLAUDE.md`: run `git status --short` before and after edits, preserve unrelated changes, and never run destructive git/shell commands without approval.

If you change this, update: root `AGENTS.md`/`CLAUDE.md`, `claudeville/CLAUDE.md`, and `docs/README.md`.

## Polling cadence: 2s server scheduler, 2s panel

The server scheduler polls every 2 s (dirty-driven broadcasts, no-op without clients) and Activity Panel refreshes selected-agent details every 2 s (`SESSION_DETAIL_PANEL_REFRESH_INTERVAL`).

If you change any of these, also revisit `ACTIVE_THRESHOLD_MS` (the active-session window must stay strictly larger than the slowest poll, or sessions will visibly flicker in and out).

## The Town band carries no ambience; it plays along with the village (D4)

`BgmDirector` runs the continuous Isle Band `Sequencer` with zero environmental ambience layers (no sea, wind, rain, wildlife, murmur, or held wait note). Wait states turn phrase ends deceptive until answered; event cues share the engine-wide `CueKit` with `SignalDirector`. Under audio decision D4, the band plays along strictly *as music*: per-building `PERCUSSION_VOICE` voices fire on each piece's authored sixteenth-note weight rows scaled by `WorkshopModel` density (silent in rests or empty buildings), while weather and season re-dress pieces via compile-time voicing variants (`music/Voicings.js`) at chunk boundaries.

If you change this, update: `claudeville/src/presentation/shared/audio/BgmDirector.js`, `audio/music/Sequencer.js`, `audio/music/Voicings.js`, `audio/DayArc.js` (`arrangementKeyframeAt`), `audio/WorkshopModel.js`, `audio/bgm/ScoreKit.js` (`PERCUSSION_VOICE`), `SignalDirector.js`, `SoundSettings.js` and `SettingsPanel.js`, the mode description in `claudeville/src/presentation/shared/README.md`, and this entry.

## One music preset, a book of distinct pieces (v0.47.1)

The retired `ambient` Village preset maps transparently to `bgm`. Presets are *Off · Signals · Town band · Town band only* (`signals | bgm | bgmOnly`, default `bgm`), each with one Volume control (no MIX sliders).

The songbook holds 40 standalone pieces (`audio/bgm/pieces/<name>.js`, 21 day / 19 night, indexed by `BgmSongbook.js`), each declaring `title`, `key`, `phases`, `energy` (`[minTier, maxTier]` across `0..4`), `arrangement`, `feel`, `engine` (`arp8`/`arpQ`/`waltz`/`block2`/`jig`/`strum`/`chug`/`gallop`/`dronePulse`), optional `groove` (`tavernStomp` day / `midnightPulse` night), and meter; cell variants may also supply authored `bass` and `counterNotes` lines. Six additional procedural instruments (`hurdyGurdy`, `shawm`, `cittern`, `bodhran`, `stomp`, `tambourine`) join the Isle Band within `MEMORY_BUDGET.music` (10 MiB). Precedence (`Voicings.voicingFor`): keyframe → piece arrangement (Isle Band; weather never swaps piece players, only softness/comp/kit/drone/air; storms keep percussion/groove at tier ≥ 3) → season cadence → weather re-dress. Night darkens pitched seats (`NIGHT_BRIGHT = 0.5`, harp/dulcimer `NIGHT_DARK_BRIGHT = 0.25`, ceiling A5); sustained block chords scale velocity by `vel/√(n·beats)` (`HELD_KINDS`).

`BgmDirector` drives two orthogonal axes from the audible `working` count: the 4 layering bands (`rest`/`light`/`steady`/`full`, no longer clamped to `light` while someone waits — deceptive cadences, `ATTENTION_DB` −2 dB, and urgent bells carry waits) and 5 activity intensity tiers (`ACTIVITY_TIERS` `0..4`, entering at `0/3/10/30/70` and exiting at `0/2/8/24/56` working agents with asymmetric holds: 10 s up, 4 s on a ≥2-tier surge that cuts cleanly at the next 4-bar chunk boundary, 60 s down, 30 s into `T0`). Both Day and Night soundtracks scale smoothly across `T0..T4`, reaching medieval tavern-revel / midnight-bardcore tracks at `T3–T4`; Settings → *More sound options* → *Band energy* (`claudeville.sound.energy`: `follow` / `calm`) caps intensity at `T1` when set to *Always calm*.

Pieces use only `ALLOWED_KEYS` (A/D/E major day — plus A/D/E minor for high-energy day pieces with `energy[0] >= 3` via `keyAllowed` — and A/D/E minor night) so fixed A/E signal cues (`SIGNAL_PITCH_CLASSES`) stay consonant; `Sequencer` publishes live key/chord to `MusicClock` and rotates the active tier's pool via a continuous shuffle bag (C7, 6-min no-return gap / 4 min if < 4 pieces, no consecutive repeat across rounds).

If you change this, update: `claudeville/src/presentation/shared/SoundSettings.js` (`SOUND_MODES`, `SOUND_PRESETS`, `SOUND_ENERGIES`), `AmbientAudioController.js` (`DIRECTOR_IDS`, `nowPlayingLine`), `TopBar.js` and `SettingsPanel.js`, `audio/BgmDirector.js` (`ACTIVITY_TIERS`, `CALM_ENERGY_MAX_TIER`, `updateActivityTier`), `audio/bgm/ScoreKit.js` (`SIGNAL_PITCH_CLASSES`, `ALLOWED_KEYS`, `keyAllowed`, `ENGINES`, `cadenceKit`, `piece`), `audio/bgm/BgmSongbook.js` and `audio/bgm/pieces/`, `audio/music/Voicings.js` (`NIGHT_BRIGHT`, `NIGHT_DARK_BRIGHT`, `GROOVE_PATTERNS`), `audio/music/Sequencer.js` (the round, tier pool/surge, `nowPlaying`, `HELD_KINDS`), `audio/music/Instruments.js` (`INSTRUMENT_LABELS`), `scripts/audio/score-analyzer.mjs`, the `audio-score-analyzer`, `audio-sequencer`, `audio-voicings`, `cue-score` and `sound-settings` tests, the audio rows in `claudeville/src/presentation/shared/README.md`, and this entry.

## Domain layer must not import from presentation

`Agent.js` (`claudeville/src/domain/entities/`) imports only domain value objects, `StatusResolver.js`, `ToolIdentity.js`, and config modules (`i18n.js`, `dialogue.js`). Logic shared across domain and presentation belongs in `src/domain/` or another lower layer (like `TokenUsage.js`), never `src/presentation/`.

## A finished lead is your move, not idle

A closed turn on a lead means the operator holds the next prompt and sits in its own `SignalLedger` bucket `yourMove` (`working + idle + waiting + yourMove + attention === total`) rather than hiding in `idle`. `isYourMove` requires `completed` from observed `awaiting_input` on a non-subagent, non-headless, non-departed, non-settled lead with no `backgroundPending` crew.

`yourMove` stays silent (outside `ACTIONABLE_BUCKETS`: no bell, toast, title count, or blink). `A` visits these leads after urgent agents (`attentionQueue`). In World mode they sit on rest seats under stone `YOUR MOVE` plates (≤ 4 full, rest chips). Server residency (`services/sessionResidency.js`) retains open orchestrated threads (`statev2.sqlite` via `orchestratedThreadState`) up to 12 h and unorchestrated leads up to 45 min in memory so finished leads do not vanish after 2 min.

If this changes, update: `claudeville/src/domain/services/SignalLedger.js`, `claudeville/src/domain/entities/World.js`, `claudeville/src/presentation/shared/AgentPresentation.js`, `claudeville/src/presentation/character-mode/AttentionPlates.js`, `claudeville/services/sessionResidency.js`, `claudeville/adapters/index.js`, `claudeville/adapters/claude.js` (`keepsThreadOpen`), and `docs/troubleshooting.md`.

## Finished villagers linger after the active roster drops them

On roster omission, `AgentManager.js` stamps `departedAt`, clears live-work/attention fields, and projects `AgentStatus.COMPLETED` for a 90 s grace (`DEPARTED_AGENT_GRACE_MS`, 15 s sweep, cap 100 evicted oldest-first; explicit `sessionEndedAt` removes immediately). Server residency separately holds unresolved `tool_pending`/questions 45 min, finished leads [until answered/settled](#a-finished-lead-is-your-move-not-idle), and silent mid-turn leads 5 min. `World.getStats()` excludes departed records and returns counts only.

Visible Worlds walk top-level exits through the gate (merging subagents into parents, orphans to Portal); hidden tabs skip walks and `_settleAfterFrameGap` (> 10 s gap) settles pending arrivals and drops departures > 30 s old.

If this changes, update: `claudeville/src/application/AgentManager.js`, `claudeville/src/presentation/App.js` (sweep start/stop), `claudeville/src/domain/entities/Agent.js`, `claudeville/src/domain/entities/World.js`, `claudeville/src/domain/services/StatusResolver.js`, `claudeville/server/watchManager.js`, the `ACTIVE_THRESHOLD_MS` and empty-sessions guidance above and in `docs/troubleshooting.md`, and residency tests.

## Git enrichment uses a bounded asynchronous stale-while-revalidate worker

`startServer` enables `configureGitEnrichmentWorker({ enabled: true })` so session enrichment returns cached snapshots immediately and refreshes asynchronously (`adapters/lib/gitWorker.js`). Only changed, generation-current snapshots publish; HEAD changes mid-job mark completions stale and schedule a rerun.

Bounds protect the hot server path (measured 92k+ cumulative git subprocesses before async worker): 2 active jobs, 32-deep shedding queue, coalesced per-project requests, 750 ms timeout, 256 KiB stdout cap, 1–30 s exponential retry backoff, and bounded ref-directory caches in `gitRepoIdentity.js` (1,024 projects LRU, 6,400 entries/project). Synchronous `refreshRepositorySync` remains only for worker-disabled legacy callers. Worker metrics are exposed at `/api/perf` (`getGitWorkerPerfStats`).

If this changes, update: `claudeville/adapters/gitEvents.js`, `claudeville/adapters/index.js`, `claudeville/server.js`, `/api/perf` diagnostics, and the related performance troubleshooting notes.

## Batching roster work for 100-agent swarms

`AgentManager.js` wraps roster updates in `eventBus.runBatch` so listeners can coalesce to one end-of-batch pass (`AttentionService.js`). `TabWriteLease.js` checks expiry per call and revalidates storage every 16 ms inside synchronous batches (dropping cached claims on `holds`/`renew`/`release`/batch end). `WebSocketClient.js` tracks `usageChanged` separately so quota-only frames skip full roster ingestion. Keep the [broadcast contract](local-api.md#websocket-messages) and [live-parity benchmark](README.md#workflow-index) aligned.

## Cross-task event contracts are load-bearing

String-keyed `eventBus` payloads are cross-layer contracts:
- `attention:raised` (`AttentionService._raise`): `{ agentId, agent, reason, waitingCount, oldestWaitMs, status, label }` consumed by `SignalDirector`, `BgmDirector`, and `AmbientAudioController`.
- `audio:cue-played` (`CueKit._emitCue`): `{ kind, agentId, label, at, ...CAPTION_FIELDS, replaces? }` emitted even without an `AudioContext` (signal route initializes at boot idle ≤ 4 s) so `Toast` captions never depend on sound.
- `attention:digest` (`AttentionService`): `{ kind: 'unattended-digest', message, type, since, until, awayMs, summary }` (up to 3 `completedAgents`), held by `Toast` until dismissed or next prompt.
- `audio:recalibrated` (`AmbientAudioController`): `{ message }` shown once as a plain notice after D5 stored-level reset.

If a field is renamed, omitted, or changes meaning, update every emitter and consumer together, the event-focused unit tests, and this entry.

## The Mine states counts, never percentages

Mine cargo and assay bench report exact quantities (`8,192 input · 32,768 cache read · observed last 60s`), never percentages, because percentages hide denominators and mix provider-reported vs estimated provenance. Spend computes strictly across consecutive fresh same-provenance observations; counter resets or provenance flips restart coverage explicitly.

If you change this, update: `LandmarkActivity.js`, the mine cargo/assay drawing in `buildings/MinePortalPainters.js`, `scripts/tests/w11-cache-ore-ratio.test.mjs`, and `docs/world-visual-qa-checklist.md`.

## A dashboard update is not a village release

`VillageDirector.triggerReleaseParade` responds only to real release events (`harbor:release-burst` and `chronicle:milestone` kind `release`, plus simulator release metadata). Dashboard version discovery lives in the changelog modal, never as a village parade.

If you change this, update: `VillageDirector.js`, `docs/design-decisions.md` (this entry), and the `release-parade` QA scenario in `docs/world-visual-qa-checklist.md`.

## One instrument per fact

Each signal has one visual encoding per surface (e.g., authored `read` strip replaces procedural book; Mine shows exact counts; `shared/BuildingInstrumentModel.js` separates presence, work, queue, and purpose with no fabricated denominators). Selecting any landmark opens its Building Sheet (`BuildingPanelModel.js` / `BuildingPanelRenderer.js`) while keeping the exterior intact; `InspectionGlass.js` reveals extra lens labels independently of selection.

If you change this, update: the pure model, its consumers in `ActivityPanel.js`/`BuildingSprite.js`/`AgentSprite.js`, and the contract summaries in `claudeville/src/presentation/character-mode/README.md`.

## Ambient camera never re-arms on a timer

Ambient mode (`CameraDirector.setAmbient`) is entered only via the dock's `FREE | AUTO | AMBIENT` control and persists as a standing choice (`cv-ambient-standing`, M8: reclaimed after boot opening and Dashboard return until FREE or AUTO is chosen). Any genuine user input releases Ambient immediately and shows its resume pip; Ambient never re-arms on a timer.

If you change this, update: `CameraDirector.js`, `App.js` (`#worldAmbient` wiring), the C6 summary in `claudeville/src/presentation/character-mode/docs/camera.md`, and the Ambient checks in `docs/world-visual-qa-checklist.md`.

## One dusk exposure contract, halos capped

All motivated lighting reads one reviewed envelope (`SOURCE_ENERGY_BUCKETS` in `AtmosphereState.js`: `daylight → settling → lamplight → deep-night`), ensuring `core > bloom`, enforcing `SOURCE_HALO_RADIUS_CAP`, and applying per-bucket `reach`/`gain` (`1/1`, `1/1`, `1.25/1.1`, `1.5/1.2`; `lamplight` bloom `0.55` / halo `1.15`, `deep-night` bloom `0.80` / halo `1.3`) once per frame in `WorldLightSources._computeFrameLightSources`. `sourceEnergyEnvelope` follows `GradeEvaluator.lampCourseAt` (heavy weather promotes 1 step, max `lamplight`); action-needed overlays sit outside this budget. Single-table budgeting prevents multiplicative dusk boosts from drowning out work cores.

If you change this, update: `AtmosphereState.js` (`SOURCE_ENERGY_BUCKETS`, `sourceEnergyEnvelope`, `sourceEnergyFor`), `_computeFrameLightSources` in `WorldLightSources.js`, `GradeEvaluator.js` (`lampCourseAt`), the halo caps in `BuildingSprite.js`, `gpu/GpuWorldPolicy.js` (the `exposure-envelope` receipt prices saved time), `scripts/tests/dusk-exposure-contract.test.mjs`, `scripts/tests/night-light-envelope.test.mjs`, and `docs/world-visual-qa-checklist.md`.

## Midnight-oil rooms count workers; lamps-clock fixtures are exempt (W6.9)

Work buildings use three night room tiers (`BuildingSprite.js`, `NightOccupancyGate.js`, `RoomGlass.js`) so inhabited villages stay legible while bright rooms still signify real work:
- **Keeper (`KEEPER_ROOM_GATE = 0.40`):** At lamp course ≥ 2 (stepping with `LamplighterRound`), room 0 of empty room-bearing buildings lights glass only (no aperture pool since `0.40 <= 0.5`).
- **Routing (`ROUTING_ROOM_GATE = 0.6`):** En-route working visitors (`isWorkingVisitor`) claim remaining rooms at `0.6` and lay aperture pools.
- **Arrived work (`1.0`):** Physically present working visitors (and arrived Tavern patrons) hold `1.0` with full spill (400 ms rise / 1600 ms fall); waiting/idle/errored bodies light nothing. By day `nightWindowGate` is `0`.

Strictly narrow `lamps`-clock fixtures exempt from occupancy: gatehouse tower windows, lake-shrine candle, midsummer bonfire (`VillageCalendar`), Command watchfires (`HEARTH_FIXTURES`), Command gate braziers, Harbor quay lantern, and Lighthouse keeper's cottage door hearth (`radius 64`, `0.55 × core`, `#ffc95e`).

If you change this, update: those fixture producers and the renderer wiring, the midnight-oil room gates, `docs/motion-budget.md`, `docs/world-visual-qa-checklist.md`, and `claudeville/src/presentation/character-mode/docs/lighting-grade.md`.

## One grade evaluator for the whole world (aesthetic plan C2)

Time of day and weather come from one pure function (`GradeEvaluator.evaluateGrade`): eight daily keyframes shifted by `SolarClock.js` (`LA-2`), weather rows (including `EY-4` snow), and moon phase — memoized as `atmosphere.lightGrade` and shared across GPU shaders (`GRADE_GLSL` / `wgsl/grade.js`), PostFX, `CanvasGrade.js`, sky/backdrop, water mood, fauna, casts, and smoke, never reading agent state.

- **Moonlit indigo night:** Night exposure `0.58`, deep night `0.51`, pre-dawn `0.56`, saturation `0.62 / 0.57`, indigo lift `[0.014, 0.018, 0.034]`, gamma `1.10`, gain `[0.80, 0.92, 1.08]`, shadowTint `[0.78, 0.90, 1.15]`, highlightTint `[0.92, 0.97, 1.04]`, `GRADE_AMBIENT_FLOOR = 0.42`, full moon `+0.05` (`MOONLIT_NIGHT_STRENGTH`). Rain/storm desaturation eases to 45 % and gamma flattening halves at night so storm nights stay darker and keep hue. Tested invariants: `noon > golden > blue > night > deep > storm-0200`, night exposure `< 0.8×` noon, saturation `0.5–0.85×` noon, night bluer than noon (`gpu-world-policy.test.mjs`).
- **Villager night hue exception:** Because costumes identify agents, bodies restore 75 % (`BODY_NIGHT_HUE`) of their albedo hue at the graded luma (`bodyNightHue` / `CanvasGrade.bodyNightPreimage`) and take `BODY_POOL_LAND = 0.12` in pools while keeping night value structure intact.
- **Lying snow:** Static/evergreen top faces take snow from the live snow bucket (0–4); GPU shaders grade exact `SNOW_ALBEDOS` stops with a gentler blue-violet/cream split tone only while snow lies (exact match prevents matching pale cloth/foam).

If you change this, update: `GradeEvaluator.js`, `GRADE_GLSL` in `gpu/GpuWorldPolicy.js` and its twin `gpu/wgsl/grade.js`, `CanvasGrade.js`, `artPalette.js` (`SNOW_ALBEDOS`), `GpuFrameState.resolveDiurnalFrame`, `scripts/tests/gpu-world-policy.test.mjs`, `scripts/tests/dusk-exposure-contract.test.mjs`, `scripts/tests/villager-night-hue.test.mjs`, `scripts/tests/winter-snow-cover.test.mjs`, and `claudeville/src/presentation/character-mode/docs/lighting-grade.md`.

## HD-2D Surface Relief by renderer

`shared/DisplaySettings.js` maps **Settings → Surface Relief** to `0` (Off), `1` (Subtle, default), and `1.65` (Rich):
- **WebGPU** with Frontier surface depth reads `surface-v1` normals, AO, and curvature in `gpu/wgsl/scene.js` (Off preserves depth order).
- **WebGL2** with Frontier applies ground-only micro-relief (`sampleGroundMicroRelief` in `gpu/GpuWorldRenderer.js`).
- **Canvas** keeps relief off with an explanatory disabled control.

## Desktop WebGPU residency budget

`gpu/GpuWorldRendererShared.js` allocates `256 MiB` on unconstrained desktop WebGPU and `160 MiB` on mobile, WebGL2, and constrained WebGPU (fallback adapter, `maxTextureDimension2D < 8192`, or `maxBufferSize < 256 MiB`). Other GPU allocations reduce cached-source headroom, alongside an independent 768-key cap. Review `GpuTextureCache.js` and the dense swarm capture when changing eviction policy.

## One pixel grid; villagers at integer 1:1 (aesthetic plan C3, D1)

Every world sprite draws at an integer multiple of the world texel (villagers 48–75 world px and trees at 1×, baked scale-1 harbor hulls, cleanEdge baked weapons, ground cues at 1 or 0.5; `scripts/sprites/texel-transform-check.mjs` bans runtime `ctx.rotate`/non-1 `ctx.scale` in ships/weapons). Crowd pressure swaps to baked 0.5× majority-vote LOD (`Compositor.halfScaleSheet`). Resting frames use integer-`k` nearest sampling; GPU flight frames use coverage-blended fat-pixel sampling across continuous dollies (`CameraCurves.js`) so texels never crawl mid-glide. Any new per-frame cost must be baked, substitute for an existing cost, or carry an `EFFECT_BUDGET` receipt.

If you change this, update: `AgentSprite.js`, `Compositor.js`, `FoliageRenderer.js`, `Camera.js`/`CameraCurves.js`, `WorldFrameRenderer.semanticGroundScale`, and the C3 notes in `claudeville/src/presentation/character-mode/README.md`.

## Master palette and the brightest-thing rule (aesthetic plan C1, D5)

`claudeville/src/config/artPalette.js` holds the named ramps, status-free `PENNANT_PALETTE` (8 hues ≥ 35° apart, OKLab ΔE ≥ 0.10 from status hues, de-collided on screen by `RepoColor.js`), and `EFFECT_COLORS`; status hues stay canonical in `theme.js` (`artPalette.js` may import `theme.js`, never the reverse). Only unresolved status marks, the selected ring, and dusk/night authored emission may reach Tier A (`L > 0.70` or `S > 0.65`).

Water/void stay at `WATER_VOID_SATURATION_MAX = 0.50` offline (runtime V6 caps: `0.44` day, `0.52` clear night, `0.37` storm over `ART_RAMPS.deepWater` and `shallowWater`), ground stays moderately muted (pooled median S `0.45–0.50`), and rate-limited uses Tier-A orchid `#f06ae0`. `npm run art:analyze` is the advisory offline audit (always exits 0).

If you change this, update: `artPalette.js`, `theme.js` (accent/provider/team/incident tables and the de-collision comment), `scripts/sprites/art-analyze.mjs`, `GroundBake.js`, `CoastBake.js`, `shared/RepoColor.js`, and `scripts/smoke/theme-tokens.mjs`.

## The ground and sea are one bake (aesthetic plan 3.2–3.5, D5)

`GroundBake.js` bakes land as one 1×1 world-pixel surface from organic class fields, 2:1 Wang luminance textures (`TerrainTileset.readTerrainCellLuma`), macro drift, contact AO, and stone lattices (replacing stretched square Wang tiles). `CoastBake.js` builds one Euclidean signed-distance coast field (`getCoastField`) into wet sand, foam lace, depth stops, stratified cliffs, and an outer ocean with horizon 4 tiles north of the island.

Water reflects the off-frame sky (`WATER_SKY_WEIGHT = 0.24`, dynamic V6 saturation cap `0.44` day / `0.52` clear night / `0.37` storm; `LA-3` violet-blue golden-hour sea, `LA-5` pewter overcast, far sea mirroring mid-sky `grade.seaFar` while sun road/glints keep horizon, `R - B < 0` across all hours/weather). Laid paving carries weathered stone (`PAVING_DRIFT_SHARE = 0.32`, `PAVING_AO_CAP = 0.68`, `ART_RAMPS.road` lighter than `grass[2]`, `ART_RAMPS.plaza` warm taupe-limestone); tree clearance reads `busyWalkTiles` only so paving lanes moves no trees. Terrain cache keys hold only pixel-changing inputs (time/weather enter via grade and `waterMoodFor`).

If you change this, update: `GroundBake.js`, `CoastBake.js`, `TerrainTileset.js`, `SceneryEngine._computeWaterShoreDistances`, `_terrainBakeKey` in `TerrainSceneBuild.js`, `scripts/world/validate-terrain.mjs`, and `claudeville/src/presentation/character-mode/docs/coast-water.md`.

## Effect language: shape is the family, colour the outcome, timing the weight (aesthetic plan C4)

Transient moments draw via `EffectStamps.js` (`fillRect`-only art-grid stamps, anticipation → 1 cream frame → 4-step follow-through → optional static residue; Minor/Medium/Major, 1 Major at a time; reduced motion shows residue only): gate violet column for arrival/departure, comet for dispatch/merge (stone returns), 8-spoke gold crown for verified success only (held back while a failure stands), red broken bracket for failure. World overlays share the same whole-texel pixel grammar (`fillPixelEllipse`, `ellipseArcDots`, `dottedCurve`, `pixelLine`, `fillConvex`, `gradeTone`).

If you change this, update: `EffectStamps.js`, `ArrivalDeparture.js`, `ChronicleMonuments.js`, `HarborTraffic.js`, `RitualConductor.js`/`WorkDownbeats.js`, `artPalette.js` `EFFECT_COLORS`, and the moments table in `docs/motion-budget.md`.

## Villager marks: one loud voice, and hues that tell siblings apart

To keep the NEEDS YOU bell loudest over villagers, working tool glyphs use parchment `#cdbf9c` (`TOOL_GLYPH_COLOR`), and open request slips stand on `waitGrip` ungraded so they stay parchment at night.

Because `claude.sonnet` dominates large crews, its sheet declares an approved exception to `ROBE_HUE_LIMIT_DEG` (`paletteSource.robeTurns`: 6 mantle/hatband/crescent turns ≥ dE 0.10 apart and ≥ dE 0.08 from status hues, keeping the cobalt robe untouched; `scripts/tests/sonnet-cloaks.test.mjs`).

If you change this, update: `ToolGlyphBadge.js`, `GuildGestures.js`, `scripts/sprites/author-roster-channels.mjs` (then re-run it and `--check`), `manifest.yaml` `paletteSource`, `domain/utils/PaletteSwap.js`, `AgentLayerRecords.js`, `services/portraitRenderer.js`, both scene shaders, and `claudeville/src/presentation/character-mode/docs/agents-motion.md`.

## Type grid and label tiers; routine names are no longer permanent (aesthetic plan C5, D2)

Both shipped bitmap faces lock to integer multiples (`Press Start 2P` 8/16/24 px, `Departure Mono` 11/22/33 px, zero bold, zero world-scaled text) to prevent dropped glyph rows/columns. World labels use five tiers: T1 always-visible stacked attention plates/beacons (named from second 1, same-kind grouping within 96 px, shrinking to chips only when crowded), T2 selected/hovered plates, T3 carved plaques with exact counts, T4 routine names only at zoom ≥ 1.6 (top 3/region, 6 at z3, dropped on overlap; operator-renamed `userNamed` sessions stay visible at every zoom), and T5 `+N` crowd tabs.

If you change this, update: `reset.css` type tokens, `theme.js` `WORLD_*_FONT_*`, `WorldLabelKit.js`, `AttentionPlates.js`, `_assignAgentOverlaySlots` in `OverlaySlotPlanner.js`, `AgentSprite._drawNameTag`, `DESIGN.md` (Whole-Pixel and No-Bold rules), and `claudeville/src/presentation/character-mode/docs/agents-motion.md`.

## Four painterly buildings re-authored (aesthetic plan D3)

Archive, Task board, Mine, Forge, and hero Command were re-authored on the 1:1 villager grid with `NightOccupancyGate`-driven emission sidecars (and Harbor/Lighthouse gained dark-by-day glass sidecars and grounded footings) so all nine landmarks share one pixel density and door scale, with provenance recorded in `manifest.yaml`.

If you change this, update: `assets/sprites/manifest.yaml` (entries, provenance, `style.assetVersion`), `BuildingVisualRegistry.js` anchors and window rects, `BuildingSprite.js`, the `world-pilot` atlas (`npm run sprites:atlas-bake`), and `scripts/tests/w4-b.building-windows.test.mjs`.

## Shot scales by visible world area (aesthetic plan D4, Waking Isle 4.1/4.5/4.8, M8, M21)

`shotScaleTiers` in `Camera.js` sizes automatic shots (survey, wide, medium, close) by visible square world pixels rather than fixed tier indices so subject framing stays consistent across laptop, 1080p, 1440p, ultrawide, and high-DPI canvases. For the canonical DPR zoom ladder, viewport table, and `autoRestTier` thresholds, see [`character-mode/docs/camera.md`](../claudeville/src/presentation/character-mode/docs/camera.md) (also routed from [Choosing Your Zoom](README.md#choosing-your-zoom)).

If you change this, update: `Camera.js` (`zoomTierLadder`, `shotScaleTiers`, `establishingShot`, `frameTierFloorForBox`), `CameraDirector.js`, `AttentionFraming.js`, `App.js` boot, `scripts/tests/camera-shot-scales.test.mjs`, `docs/motion-budget.md`, and `claudeville/src/presentation/character-mode/docs/camera.md`.

## Work is density, not per call

`WorkshopModel.js` derives per-building work density and saturating accent rates (`ACCENT_CAP_PER_MIN = 18`) from non-stale `working` agents' `currentTool` (and Mine token burn), driving Town band percussion (`BgmDirector.percussionDensities`) without ever firing one sound per tool call — preventing poll-cadence metronomes while making busy vs stalled workshops audible.

If you change this, update: `claudeville/src/presentation/shared/audio/WorkshopModel.js` and `scripts/tests/audio-workshop-model.test.mjs`, `BgmDirector.js` (`percussionDensities`), `audio/bgm/ScoreKit.js` (`PERCUSSION_VOICE`) and each piece's `percussion` rows, `audio/music/Sequencer.js` (the percussion draw), the audio rows in `claudeville/src/presentation/shared/README.md`, and this entry.

## Captions exist from boot and follow one setting

Because sound is opt-in and off by default, `TopBar._scheduleAudioRoute` initializes the signal route at boot idle (≤ 4 s) without an `AudioContext` so every admitted cue emits `audio:cue-played` for `Toast` captions. `Toast.cueCaptionShown` enforces SET *Captions* (`Automatic` / `Signals only` / `Signals and events` / `Everything I can hear`): signals always caption; return digest uses `attention:digest` instead; desktop alerts send `silent` while the village bell can sound, coalesce bursts (`> 2` in 1 s), and deduplicate via `sessionStorage` across reloads.

If you change this, update: `claudeville/src/presentation/shared/Toast.js` (`CUE_STRATUM`, `cueCaptionShown`, `formatCueCaption`), `SoundSettings.js` (`CAPTIONS_KEY`), `SettingsPanel.js` (*Captions*), `TopBar.js` (`_scheduleAudioRoute`), `AmbientAudioController.js` (the signal timer), `audio/cues/CueKit.js` (`CAPTION_FIELDS`), `application/AttentionService.js` (silent alerts), `scripts/tests/audio-caption-policy.test.mjs` and `r1-19.cue-captions.test.mjs`, the probe's `captions` and `captionprobe` checks (`scripts/audio/README.md`), the `audio:cue-played` contract above, and this entry.

## A wait is a state: the ladder and the waiting cadence

An unanswered wait stays audible by growing more frequent, never louder. In the Town band, phrase ends turn deceptive (`V→vi`) and music ducks 2 dB (`ATTENTION_DB`) until answered (`Sequencer.setWaiting`); *Signals* rings `answered` on resolution. `UrgencyLadder.js` (1 Hz) schedules reminders on the oldest unacknowledged wait (L2 2 min, L3 6 min, L4 15 & 30 min, then L2 every 30 min; errors stop at L3, quota after L2; configurable via SET *Reminders*). Selecting the agent acknowledges its wait.

If you change this, update: `claudeville/src/presentation/shared/audio/BgmDirector.js`, `audio/music/Sequencer.js` (the waiting cadence), `SignalDirector.js` (`_applyWaiting`, the `answered` strike), `audio/UrgencyLadder.js` and `AmbientAudioController.js` (`_ladderTick`), `SoundSettings.js` and `SettingsPanel.js` (*Reminders*), the probe's `honesty`, `ladder` and `townband` checks, and this entry.

## A blurred window keeps playing; the Town band leans back 3 dB (D3)

Because ClaudeVille often sits on a secondary monitor, SET *In the background* defaults to *Keep playing*, lowering the Town band music fader by −3 dB (`BLUR_MUSIC_DB`) while compensating cue metering (`AudioEngine.setBedCompensation`) so signals stay unshifted. Hidden tabs always pause and suspend the context (waking only the cue path for urgent bells), resuming in place unless absent > 10 min or crossing day/night.

If you change this, update: `claudeville/src/presentation/shared/AmbientAudioController.js` (`BLUR_MUSIC_DB`, `_syncQuietMix`, `_pageInactive`, `_pause`, `RESUME_RESTART_MS`), `audio/AudioEngine.js` (`setBedCompensation`), `SoundSettings.js` and `SettingsPanel.js` (*In the background*), the probe's `pause`, `away` and `continuity` checks, and this entry.

## Discrete sounds are placed once; nothing follows the camera (D8)

Every cue or outcome is spatially placed once at schedule time via `SpatialField.place` (`resolveCueSpot` in World, fixed `ISLAND_MAP` in Dashboard; signal cues stay listener-centred `|pan| <= 0.3`, `air <= 0.12`). Nothing tracks the camera per frame, and Town band seats stay fixed.

If you change this, update: `claudeville/src/presentation/shared/audio/SpatialField.js` (`place`, `resolveCueSpot`, `ISLAND_MAP`), `SignalDirector.js` and `BgmDirector.js` (the cue spots), `scripts/tests/audio-spatial-field.test.mjs` and `r2-03.spatial-audio.test.mjs`, and this entry.

## The Tavern replaces the Observatory: a rest place, not a workplace

The Observatory is retired; web tools route to the Portal, and the Tavern (`capacity.work = 0`) is strictly a rest place for idle villagers, finished leads, and leads waiting on subagents. Arrived sitters and `REST_STANDS` bar/yard standers (`_arrivedPatronBuilding`) are *patrons*: they light Tavern rooms/hearth/smoke and populate its separate patron plaque cell (count, oldest wait, full at 8 seats) without triggering V8 working-visitor parts/doors. Waiting leads follow the 1/5/15-min ladder (tankard set down at 5 min, slumped at 15 min).

If you change this, update: `claudeville/src/config/buildings.js`, `claudeville/src/domain/services/ToolIdentity.js`, `claudeville/src/presentation/character-mode/RestSeats.js`, `DayRoutine.js`, `BuildingSprite.js` (`_patronIdsByType`, `_plaqueCountsByType`), `config/townPlan.js` (`REST_STANDS`), `VisitTileAllocator.js` (`restAt`), `AgentMotionController.js` (`_restAtFor`), `AgentSprite.js` (`_patronWaitTier`), and this entry.

## The Harbor keys on the repository, departs by containment, and colours by repo

A repository is its main worktree path (`repoRoot`, resolved without subprocesses in `gitRepoIdentity.js`), not a session `cwd`. Everything keys on `repoRoot || project` (`HarborState.harborRepoKey`), branch lanes key on `(repoRoot, branch)`, and each ship represents one commit SHA.

- **Containment departure & convergence:** Verified `landedShas` (remote-tracking ref containment, plus squash-merge file equality and rebase patch-id detection) depart docked ships regardless of branch/checkout; without `landedShas`, pushes depart their own lane only (`tagsOnly`/`deleted`/resets sail nothing). Given a complete wire snapshot, vanished docked commits scuttle and forget so live state matches reload.
- **Inbound hulls, obstacles & result gating:** Pull, fetch, and PR cutters carry no local cargo (fetches share the PR outer-roadstead lattice `HN-1`, pulls retire 36 s after arrival). Sea stacks inflate by 1 tile in the water field and beacon rock bounds outer roadstead rows (`HN-2`). Commands land only on reported success (`gitEventLanded`); later results re-apply via `harborEventSignature`.
- **Presentation decisions:**

| # | Decision | Rationale |
| --- | --- | --- |
| D1 | Worktree fleets are sub-squads inside their repo's anchorage wearing repo colour + notched pennon. | Worktrees share one repo; separate slots would exhaust anchorages and split cargo. |
| D2 | Harbor pier channels fill first by activity; coast slots take overflow (sticky). | Fleets belong at port; sticky slots stop berth churn. |
| D3 | Directional hulls author SW & NW views; SE & NE bake as texel mirrors. | Prevents stern-first sailing while obeying C3 zero-transform rules. |
| D4 | Split into `HarborState.js` (reducer), `HarborLayout.js` (geometry), and `HarborTraffic.js` (renderer). | Makes reducer and routing testable in Node without DOM/art. |
| D5 | Card shows git author/`Co-Authored-By` and distinguishes `by <agent>` vs `seen by <agent>`. | A repo scan proves observation, not authorship. |
| D6 | Ship cohesive identity/motion/art changes together. | Avoids half-contract releases. |
| D7 | Harbor shares Painted Isle materials + glowing tide clock. | Unifies visual language across all landmarks. |
| D8 | Harbor stands on a walkable stone quay with piled piers. | Connects town ground cleanly to port water. |

Colour is the repository everywhere (`RepoColor.repoProfile`); branch kind is pennon shape + text, never hue.

If you change this, update: `claudeville/adapters/gitEvents.js`, `claudeville/src/presentation/shared/GitEventIdentity.js`, `RepoColor.js`, `HarborLedger.js`, `character-mode/HarborState.js`, `HarborLayout.js`, `HarborTraffic.js`, `HarborHulls.js`, the `harbor-*` tests (`scripts/tests/README.md`), [`local-api.md`](local-api.md), the adapter contract, and this entry.

## The Lighthouse keeps the watch (v0.61.2)

The Lighthouse (`watchtower`) hosts external waits: `Monitor`, Codex `sleep`, Claude `ScheduleWakeup`, wait/poll shell commands, and CI checks (`gh run watch|view|list`, `gh pr checks`), taking phase `watching` with zero workshop percussion. Precedence ensures command-anchored git, validation, mutation, or build commands win over leading `sleep` (`WL-2`). Remote-agent delegation waits stay out (`WL-4`); unambiguous MCP read/edit verbs route to Archive/Forge after name-specific rules.

If you change this, update: `claudeville/src/domain/services/ToolIdentity.js` (`CI_WATCH_COMMAND_PATTERN`, `WATCH_COMMAND_PATTERN`), `VisitIntentManager.js` (`phaseFromToolClassification`), `VisitIntentSemantics.js` (`WORKING_PHASES`), `scripts/tests/tool-identity-vocabulary.test.mjs`, and this entry.

## The Archive takes all reading and searching; the Forge takes editing and writing

All local reading and searching (including `Read`, `Grep`, `Glob`, `LS`, lowercase aliases, and read-only `inspect-code` shell commands) route to the Archive; the Forge is strictly for editing, writing, patching, generating, and mutating code.

If you change this, update: `claudeville/src/domain/services/ToolIdentity.js`, `scripts/tests/tool-identity-lowercase.test.mjs`, `scripts/tests/tool-identity-vocabulary.test.mjs`, `scripts/tests/work-display.test.mjs`, and this entry.

## A chat needs a free partner, and a one-sided chat ends

Chat matching (`IsometricRenderer`) pairs a sender only with a free, unclaimed recipient (claiming it during approach so fan-out messages send one walker, `AP-2`), cancels arrivals if the target becomes busy, ends unreciprocated chats after `ONE_SIDED_CHAT_GRACE_MS` (8 s), and excludes bridge decks/landings (`BR-5`).

If you change this, update: `claudeville/src/presentation/character-mode/IsometricRenderer.js` (chat matching), `AgentSprite.js` (`ONE_SIDED_CHAT_GRACE_MS`, `startChat`/`endChat`), `scripts/tests/agent-message-pairing.test.mjs`, and this entry.

## The client identity stores are bounded

Chronicle biographies prune entries unseen for 180 days (`ChronicleStore` `RETENTION_MS.biographies`, re-founded on return). `GeneratedNameStore.js` caps `localStorage` entries at 512 (`GENERATED_NAME_CACHE_LIMIT`), evicting LRU while protecting live roster identities and fresh writes.

If you change this, update: `claudeville/src/infrastructure/ChronicleStore.js` (`RETENTION_MS`), `claudeville/src/application/GeneratedNameStore.js` (`GENERATED_NAME_CACHE_LIMIT`, the stored-name prune), `scripts/tests/r1-17.chronicle-retention.test.mjs`, `scripts/tests/client-generated-names.test.mjs`, and this entry.

## The Pharos shows a light, not a beam (2026-11-24)

Horizontal beams have no readable heading in 2:1 orthographic isometric projection, so the geometric beam/sea-cone pipeline is retired. Instead, at full lamplight (`lampCourse >= 2`), the Pharos renders a stepped overlay light characteristic (`WatchtowerPainters.js`): `Fl 6 s` (`43 × 140 ms`, 840 ms pass `[1, 2, 3, 3, 2, 1]`) at rest and `Fl(2) 6 s` (second pass at step 9) while `watchtower` has working visitors (`V8`), with Bayer halo courses, an edge-on horizontal flare at lamp height, and a synced `beaconFire[4]` water column across all three backends (steady under reduced motion; lamp, 4 Hz lens, smoke, and embers remain clock-only).

If you change this, update: `claudeville/src/presentation/character-mode/buildings/WatchtowerPainters.js` (`pharosFlashCourseAt`, `drawPharosFlare`), `BuildingSprite.js` (`_drawWatchtowerFire`, `_lighthouseWatched`), `BuildingLightSources.js` (`lighthouseColumnSource`), `claudeville/src/presentation/character-mode/__simfixture__/WorldScenarios.js` (`LIGHTHOUSE_WATCH_SCENARIO`), `scripts/tests/lighthouse-fire.test.mjs`, `docs/world-visual-qa-checklist.md`, `docs/motion-budget.md`, `claudeville/src/presentation/character-mode/docs/lighting-grade.md`, and this entry.
