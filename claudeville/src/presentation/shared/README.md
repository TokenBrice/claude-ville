# Shared Presentation Components

UI components shared by World and Dashboard mode. They communicate over `eventBus` and avoid renderer-specific imports (the exception is `audio/` importing pure `character-mode/AtmosphereState`, `SeasonalAmbience`, and `GradeEvaluator` so sound tracks time/weather while World stops).

Desktop-first: `/` assumes ≥ 1280 px viewports with no responsive shrinking. `/m/` (`:root[data-cv-profile="mobile"]`, `mobile.css`) and `/strip/` (`:root[data-cv-profile="strip"]`, `strip.css`) adapt the shell via profile stylesheets and `ProfileMode.js`.

## File Map

| File | Responsibility |
| --- | --- |
| `TopBar.js` | 44 px desktop bar: KPI stacks (`#badgeAttention` for `NEEDS YOU`/`ERROR`/`LIMIT` + `OLDEST` wait via `SignalLedger`; `YOUR MOVE · WORKING · IDLE · WAITING`; `TOKENS SEEN TODAY` / `SINCE HH:MM` via `SpendLedger`, [`GET /api/spend`](../../../../docs/local-api.md#daily-spend), and Spend Map), fault rail, permanent FPS counter, connection chip (`SYNCING`/`DEGRADED`/`SIMULATED`/`RETOLD`), witness clock/weather, and 44 px sound group (`#topbarSoundToggle`, `#soundPanel`, `M`). |
| `TopBarPopoverController.js`, `TopBarAttentionParts.js`, `TopBarConnectionPopover.js`, `TopBarSpendPopover.js`, `TopBarSoundPopover.js`, `TopBarChangelog.js` | Shared top-bar popover controller, actionable attention bucket specs, connection/spend/sound popovers, and inline changelog modal rendering. |
| `Sidebar.js` | Collapsible 216/40 px project-grouped agent list (44 px rows, 32 px `AvatarCanvas` busts, crew rails folding > 8 while keeping actionable members visible, `crewProgress`, repo swatch), `HarborLedger`, `#attentionShelf`, and `#yourMoveShelf`. |
| `ActivityPanel.js` | 320 px drawer in agent mode (character sheet, needs-you card, Session/Resume, closed-turn `Final message`, Cost & Tokens, working-set bench, Journey, pins) or building mode (`BuildingPanelModel` + `BuildingPanelRenderer`). Exits on `--cv-step-in`; stays read-only when viewed agent departs (UI-13). |
| `ActivityPanelShared.js`, `ActivityBuildingHost.js`, `ActivityExecutionTree.js`, `ActivityJourneySection.js`, `ActivityLifeChronicleSection.js`, `ActivityPinsController.js` | Extracted `ActivityPanel` helpers: shared departed/glyph utilities, building-mode host, execution tree & working-set bench, Journey breadcrumbs, Book of Lives & narrative feed, and pinned-session comparison controller. |
| `BuildingInstrumentModel.js` | Pure building metrics: presence, work signal, deduplicated queue, and purpose (unknown denominators stay text-only). |
| `BuildingPanelModel.js` | DOM-free Building Sheet model for all 9 buildings: header, KPI strip, capacity line, sorted roster, redaction, Mine burn-only rollups (quotas live at Runic Tide-Terrace), and per-section signatures. |
| `BuildingPanelRenderer.js` | Renders Building Sheets with 64×64 guild medallions, signature-gated `<section>` updates preserving focus (`data-focus-key`) and open `<details>`, lazy overflow rows, and scoped `subscribeElapsedText` cleanup. |
| `SettingsPanel.js` | Four-section Settings surface (Sound & Alerts, Display & World, Providers / Watchtowers, System & Diagnostics) backed by `SoundSettings`, `DisplaySettings`, `VillageWeatherSettings`, and `ClientPerfMetrics`. |
| `ChroniclePanel.js`, `ChronicleTapestry.js` | Chronicle modal: `DAY BOOK` (`WATCH THIS DAY` -> `?retold=<date>`), `HALL OF LIVES` (`readBiographies`, 180-day lineage, no leaderboard stats), 1200×1600 Tapestry PNG export, and Illuminated Chronicle (`ChronicleStoryCompiler.js`). |
| `ChronicleLoom.js` | Deterministic weaver and lossless PNG encoder (`encodeLoomPng`, byte-identical in Node/browser): 24 hourly 96×72 panels with weighted cells (`release` 6, `push` 5, `mended`/open error 4, `commit`/wait ≥ 5 m 3, `compacted`/limit 2, `completed` 1). |
| `BookOfLivesModel.js` | Bounded biography chapters and milestones for Activity Panel and Hall of Lives. |
| `ToolHistoryView.js`, `WorkWaterfallModel.js` | Execution trees, tool exit chips, mended-command brackets, and causal Journey waterfall (wait reasons, exact durations, silence `stall` rows). |
| `AvatarCanvas.js` | Reactive 64×64 portraits (`portrait.png`, `portrait.alert.png`, `portrait.celebrate.png`) for 46 villagers across `niche`, `chip`, `nicheRoomy`, `hero`, and `sheet` sizes, plus sheet-crop fallback. |
| `PostcardStudio.js`, `RetoldScrubber.js` | `Shift+P` crop/PNG/6 s Living Postcard studio; `?retold=YYYY-MM-DD` 24 h scrubber (Space, 1×–8×, chapter/pin jumps, theatre mode). |
| `HarborLedger.js`, `HarborFleetCard.js`, `HarborPanelEvents.js` | Harbor ledger grammar and monograms (`assignMonograms`, `harbor:focus-fleet`); floating/bottom-sheet fleet card following ships; panel PR/check normalization and sticky publication checks. |
| `QuotaModel.js`, `QuotaLedgerCard.js` | Pure `/api/usage` window parsing & primary-reading selection (`QuotaModel`) shared across Dashboard, World pillars, and Runic Tide-Terrace 4-provider (`Claude`, `Codex`, `GLM`, `Antigravity`) weekly/5 h quota card (`QuotaLedgerCard`, bottom sheet on `/m/`). |
| `WorldHoverPlate.js`, `ChromeTooltip.js` | Walnut hover plate (250 ms dwell, 120 ms grace, reserved-rect avoidance, 4 s touch hold) and single `#cvTip` chrome tooltip (`data-tip`, never `title`). |
| `Modal.js`, `Toast.js` | Stepped `--cv-step-in` modal (`onClose`, post-exit clear) and bottom-right toasts (boot-silent joins, Dashboard SR-only attention, `cueCaptionShown` captions, return digest, burst folding). |
| `AmbientAudioController.js`, `SoundSettings.js`, `SoundInvite.js` | DOM-free audio controller (`Off · Signals · Town band · Town band only`, `bgmOnly` keeps music without bells or muting OS alerts, `window.__claudevilleAudio()`), preference store, and invite/gesture prompts. |
| `audio/` | `AudioEngine` (music/cue buses, −1.5 dBFS limiter, `OutputStage` Speakers/Headphones/Mono, `Loudness`, `DuckScheduler`, `CueLevel`, `Filters`), `Transport` (250 ms lookahead), `IslandAir`, `SpatialField`, `SampleBank` (`MEMORY_BUDGET` LRU), `DayArc`, `SignalDirector` + `UrgencyLadder` + `TerminalPresence` + `AudibleWorld` + `cues/CueKit`/`CueGovernor`/`CueScore`, and `BgmDirector` (5-tier activity scaling `T0..T4`, `Band energy` follow/calm) + `music/Sequencer`/`Instruments`/`Voicings` + `WorkshopModel` + `bgm/BgmSongbook` (40 pieces in `bgm/pieces/`, `ScoreKit`, `Evensong`, `BandEngine`). |
| `DisplaySettings.js`, `VillageWeatherSettings.js`, `ProfileMode.js` | Surface Relief, HDR highlights, Signage, Speech, HDR status; `modeled`/`real-sky`/`idyllic` weather (offline unless `real-sky`); `isMobileProfile()` guard. |
| `SessionDetailsService.js` | Shared `/api/session-detail(s)` cache, dedupe, snapshot-stamp invalidation (UI-8), stale fallback, and timeouts. |
| `AgentSelection.js`, `AgentPresentation.js`, `ModelVisualIdentity.js` | `agent:selected`/`agent:deselected` helpers; status/freshness/emblem/disclosure helpers; canonical model labels, colors, sprite IDs, effort accessories, and `agentSignature`. |
| `RepoColor.js`, `TeamColor.js`, `EventShapes.js`, `UiAssets.js` | Status-free 8-hue `PENNANT_PALETTE` keyed by `repoRoot` + branch pennons; `HARNESS_HUES` & sash trim; 8×8->16×16 event motifs; `claudeville/assets/ui/` crest loader. |
| `GitEventIdentity.js`, `SearchIndex.js`, `Formatters.js` | Client harbor wire normalization (`normalizeGitEvent`, `rewritten`, `normalizePushStatus`); multi-field search index; status/path/number/cost/hash formatters. |
| `DomSafe.js`, `SafeStorage.js`, `DisposerRegistry.js`, `ShortcutGuard.js`, `ReservedRects.js`, `ClientPerfMetrics.js` | Safe DOM helpers; guarded `Storage`; cleanup registry (`add`/`listen`); global shortcuts (`A`, `M`, `/`, Ctrl/Cmd+K); V8 `getReservedRects`; opt-in `window.__claudeVillePerf` + 10-min `memoryTrend()`. |

## Event Ownership

- Emit `agent:selected`/`agent:deselected` via `AgentSelection.js`. `ActivityPanel.hide()` emits `agent:deselected` so `App.js` clears World follow; clicking empty World clears selection/follow and closes the panel.
- `BUILDING_EVENTS.SELECTED` opens building mode (never over Dashboard), emits `agent:deselected`, and coalesces refreshes to 1/frame (paused while hidden; 5 s fallback for 25 s/60 s expiries; `usage:updated` never refreshes a building). `BUILDING_EVENTS.DESELECTED` clears it.
- `TopBar` consumes App's canonical `village:state` (never re-reduces WS/watcher events), paints chrome on next rAF, and samples modeled atmosphere once/min in Dashboard. FPS stays permanent (`FPS idle` when suspended/Dashboard, `0 FPS` only on genuine zero).
- `SpendLedger` records changed residents immediately and persists per microtask cohort; `ChroniclePanel` reads `SpendLedger.readDay()` for UI and CSV/Markdown exports. Biography and affinity services write dirty snapshots atomically via `ChronicleStore.putBiographies`/`putAffinities`.

## Session Detail Fetching

Always use `sessionDetailsService.fetchSessionDetail(agent)` or `fetchSessionDetailsBatch(agents)` — never fetch `/api/session-detail(s)` directly. Pinned comparisons defer fetches while Activity Panel is closed and validate against visible pins.

- Key: `provider::project::sessionId` · Fresh TTL: `5000 ms` (invalidated earlier on snapshot advance) · Stale TTL: `15000 ms` (background refresh) · Max: `128` · Timeout: `4000 ms` · Failures return stale data or `null`.

## Model Visual Identity

`ModelVisualIdentity.js` combines `../../config/models.json` (`models.generated.js` via `npm run models:generate`) with effort/accessory policy keyed by `modelClass`. World, Dashboard, and Activity Panel all read it instead of duplicating model parsing.

## Evensong (Wave 6)

At 21:00 (once/day, Town band active, verified work present), `BgmDirector` runs `composeEvensong(dayEvents, phaseKey)` (`audio/bgm/Evensong.js`, `BandEngine.js`): 16 bars 4/4 at 72 bpm, lead/bass/comp at −3 dB (no percussion), cancelled if no breath arrives within 4 min. Bars 1–14 trace commits/pushes/releases (pentatonic, ≤ 4 notes/bar, ≤ 2-step leaps); bars 15–16 end on the plagal tag or held degree-2 suspension if an error stays open. Checked by `scripts/audio/lib/evensong-grammar.mjs` (`scripts/tests/evensong.test.mjs` and `npm run audio:probe:fast`).

## Validation

Run `npm run verify:render` (`-- --sound` for top-bar/audio), then check on the maintained server: cross-mode selection, Activity Panel close clearing World follow, building/agent switching, mode switch with panel open, and bounded `/api/session-detail(s)` polling.
