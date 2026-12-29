# Shared Presentation Components

UI components shared by World and Dashboard mode. Components communicate over `eventBus` and avoid renderer-specific imports (the intentional exception is `audio/` importing pure `character-mode/AtmosphereState`, `SeasonalAmbience`, and `GradeEvaluator` so sound tracks time/weather while World is stopped).

Desktop-first: `/` targets viewports ≥ 1280 px with no responsive shrinking. `/m/` (`:root[data-cv-profile="mobile"]`, `mobile.css`) and `/strip/` (`:root[data-cv-profile="strip"]`, `strip.css`) adapt the same shell via profile stylesheets and `ProfileMode.js` guards.

## File Map

| File | Responsibility |
| --- | --- |
| `TopBar.js` | 44 px desktop top bar: KPI stacks (`#badgeAttention` for `NEEDS YOU`/`ERROR`/`LIMIT` + `OLDEST` wait via `SignalLedger`; `YOUR MOVE · WORKING · IDLE · WAITING`; `TOKENS SEEN TODAY` / `SINCE HH:MM` via `SpendLedger` & [`GET /api/spend`](../../../../docs/local-api.md#daily-spend) + Spend Map), fault rail, permanent FPS counter, connection chip (`SYNCING`/`DEGRADED`/`SIMULATED`/`RETOLD`), witness clock + weather glyph, and 44 px sound group (`#topbarSoundToggle`, `#soundPanel`, `M`). |
| `Sidebar.js` | Collapsible 216/40 px project-grouped agent list (44 px rows, 32 px `AvatarCanvas` busts, crew rails folding > 8 while keeping actionable members visible, `crewProgress`, repo swatch), Harbor ledger (`HarborLedger`), `#attentionShelf`, and `#yourMoveShelf`. |
| `ActivityPanel.js` | 320 px drawer in agent mode (character sheet, needs-you call card, Session/Resume, closed-turn `Final message`, Cost & Tokens, working-set bench, Journey, pins) or building mode (`BuildingPanelModel` + `BuildingPanelRenderer`). Exits on `--cv-step-in`; stays read-only when viewed agent departs (UI-13). |
| `BuildingInstrumentModel.js` | Pure building metrics: presence, active work signal, deduplicated queue, and purpose (unknown denominators stay text-only). |
| `BuildingPanelModel.js` | Pure DOM-free Building Sheet view model for all 9 buildings: header, KPI strip, honest capacity line, sorted live roster, truthful redaction, Mine burn-only rollups (quotas live at the Runic Tide-Terrace), and per-section signatures. |
| `BuildingPanelRenderer.js` | Renders Building Sheets with 64×64 guild medallions, signature-gated `<section>` updates preserving focus (`data-focus-key`) and open `<details>`, lazy overflow rows, and scoped `subscribeElapsedText` cleanup. |
| `SettingsPanel.js` | Four-section Settings surface (Sound & Alerts, Display & World, Providers / Watchtowers, System & Diagnostics) backed by `SoundSettings`, `DisplaySettings`, `VillageWeatherSettings`, and `ClientPerfMetrics`. |
| `ChroniclePanel.js`, `ChronicleTapestry.js` | Chronicle modal with `DAY BOOK` (`WATCH THIS DAY` -> `?retold=<date>` when live trail samples exist), `HALL OF LIVES` (`readBiographies`, 180-day lineage memory, no leaderboard stats), 1200×1600 Tapestry PNG export, and Illuminated Chronicle (`ChronicleStoryCompiler.js`) generation/gallery. |
| `ChronicleLoom.js` | Pure deterministic weaver and zero-dep lossless PNG encoder (`encodeLoomPng`, byte-identical in Node/browser): 24 hourly 96×72 panels with weighted event cells (`release` 6, `push` 5, `mended` 4, open error 4, `commit` 3, wait ≥ 5 m 3, `compacted`/limit 2, `completed` 1). |
| `BookOfLivesModel.js` | Bounded biography chapters and milestones for Activity Panel and Hall of Lives. |
| `ToolHistoryView.js`, `WorkWaterfallModel.js` | Execution trees, tool exit chips, mended-command brackets, and causal Journey waterfall (reported wait reasons, exact durations, silence `stall` rows). |
| `AvatarCanvas.js` | Reactive 64×64 portraits (`portrait.png`, `portrait.alert.png`, `portrait.celebrate.png`) for all 46 villagers across `niche`, `chip`, `nicheRoomy`, `hero`, and `sheet` sizes, plus legacy sheet-crop fallback. |
| `PostcardStudio.js`, `RetoldScrubber.js` | `Shift+P` postcard crop/PNG/6 s Living Postcard studio; `?retold=YYYY-MM-DD` 24-hour playback scrubber (Space, 1×–8×, chapter/pin jumps, theatre mode). |
| `HarborLedger.js`, `HarborFleetCard.js`, `HarborPanelEvents.js` | Pure harbor ledger grammar and shield monograms (`assignMonograms`, `harbor:focus-fleet`); floating/bottom-sheet fleet card following clicked ships; panel-only PR/check normalization and sticky publication checks. |
| `QuotaLedgerCard.js` | Runic Tide-Terrace 4-provider (`Claude`, `Codex`, `GLM`, `Antigravity`) weekly/5 h quota card with pace estimate and shared 1 Hz countdowns (bottom sheet on `/m/`). |
| `WorldHoverPlate.js`, `ChromeTooltip.js` | Walnut canvas hover plate (250 ms dwell, 120 ms grace, reserved-rect avoidance, 4 s touch hold) and single `#cvTip` CSS-anchored chrome tooltip (`data-tip`, never `title`). |
| `Modal.js`, `Toast.js` | Stepped `--cv-step-in` modal primitive (`onClose`, post-exit clear) and bottom-right toast stack (boot-silent joins, Dashboard screen-reader-only attention, `cueCaptionShown` audio captions, return digest, burst folding). |
| `AmbientAudioController.js`, `SoundSettings.js`, `SoundInvite.js` | DOM-free audio controller (`Off · Signals · Town band · Town band only`, `bgmOnly` keeps music without bells or muting OS alerts, `window.__claudevilleAudio()`), pure preference store, and first-attention invite / gesture-start prompts. |
| `audio/` | `AudioEngine` (music/cue buses, −1.5 dBFS limiter, `OutputStage` Speakers/Headphones/Mono, `Loudness`, `DuckScheduler`, `CueLevel`, `Filters`), `Transport` (250 ms lookahead), `IslandAir`, `SpatialField`, `SampleBank` (`MEMORY_BUDGET` LRU), `DayArc`, `SignalDirector` + `UrgencyLadder` + `TerminalPresence` + `AudibleWorld` + `cues/CueKit`/`CueGovernor`/`CueScore`, and `BgmDirector` + `music/Sequencer`/`Instruments`/`Voicings` + `WorkshopModel` + `bgm/BgmSongbook` (19 pieces in `bgm/pieces/`, `ScoreKit`, `Evensong`, `BandEngine`). |
| `DisplaySettings.js`, `VillageWeatherSettings.js`, `ProfileMode.js` | Persists Surface Relief, HDR highlights, Signage, Speech display, and HDR status; manages `modeled`/`real-sky`/`idyllic` weather (strictly offline unless `real-sky`); `isMobileProfile()` guard. |
| `SessionDetailsService.js` | Shared `/api/session-detail` and `/api/session-details` cache, dedupe, snapshot-stamp freshness invalidation (UI-8), stale fallback, and timeout handling. |
| `AgentSelection.js`, `AgentPresentation.js`, `ModelVisualIdentity.js` | Centralized `agent:selected`/`agent:deselected` helpers; status/freshness/emblem/disclosure helpers; canonical model labels, colors, sprite IDs, effort accessories, and zoom-stable `agentSignature`. |
| `RepoColor.js`, `TeamColor.js`, `EventShapes.js`, `UiAssets.js` | Status-free 8-hue `PENNANT_PALETTE` keyed by `repoRoot` + branch pennon shapes; teammate harness hues (`HARNESS_HUES`) & sash trim; 8×8->16×16 authored event motifs; `claudeville/assets/ui/` crest/emblem image loader. |
| `GitEventIdentity.js`, `SearchIndex.js`, `Formatters.js` | Client half of harbor wire normalization (`normalizeGitEvent`, `rewritten`, `normalizePushStatus`); prioritized multi-field search index; status/path/number/cost/hash formatters. |
| `DomSafe.js`, `SafeStorage.js`, `DisposerRegistry.js`, `ShortcutGuard.js`, `ReservedRects.js`, `ClientPerfMetrics.js` | Safe DOM helpers; guarded `Storage` wrappers; deterministic cleanup registry (`add`/`listen`); global shortcut guard (`A`, `M`, `/`, Ctrl/Cmd+K); V8 chrome occlusion rects (`getReservedRects`); opt-in `window.__claudeVillePerf` + 10-min `memoryTrend()`. |

## Event Ownership

- Emit `agent:selected` / `agent:deselected` through `AgentSelection.js`. `ActivityPanel.hide()` emits `agent:deselected` so `App.js` clears World follow; clicking empty World space clears selection/follow and closes the panel.
- `BUILDING_EVENTS.SELECTED` opens Activity Panel building mode (never over Dashboard), emits `agent:deselected`, and coalesces refreshes to 1/frame (paused while hidden; 5 s fallback tick for 25 s/60 s expiries; `usage:updated` never refreshes a building). `BUILDING_EVENTS.DESELECTED` clears it.
- `TopBar` consumes App's canonical `village:state` (never re-reduces WS/watcher events), paints resident chrome on next rAF, and samples modeled atmosphere once/min while Dashboard is visible. The FPS counter is permanent (`FPS idle` when suspended/Dashboard, `0 FPS` only on genuine numeric zero).
- `SpendLedger` observes changed residents immediately and persists once per microtask cohort; `ChroniclePanel` reads `SpendLedger.readDay()` for both UI and CSV/Markdown exports. Biography and affinity services write dirty snapshots atomically via `ChronicleStore.putBiographies` / `putAffinities`.

## Session Detail Fetching

Always use `sessionDetailsService.fetchSessionDetail(agent)` or `fetchSessionDetailsBatch(agents)` — never fetch `/api/session-detail(s)` directly from components. Pinned comparisons defer fetches while Activity Panel is closed and validate responses against the current visible pin set.

- Cache key: `provider::project::sessionId` · Fresh TTL: `5000 ms` (invalidated earlier if live snapshot moves past stamped state) · Stale TTL: `15000 ms` (background refresh) · Max entries: `128` · Timeout: `4000 ms` · Failed fetches return stale data or `null`.

## Model Visual Identity

`ModelVisualIdentity.js` combines `../../config/models.json` (`models.generated.js` via `npm run models:generate`) with effort/accessory policy keyed by `modelClass`. World, Dashboard, and Activity Panel must all read it instead of duplicating model parsing.

## Evensong (Wave 6)

At 21:00 (once/day, Town band active, verified work present), `BgmDirector` composes `composeEvensong(dayEvents, phaseKey)` (`audio/bgm/Evensong.js`, `BandEngine.js`): 16 bars 4/4 at 72 bpm, lead/bass/comp at −3 dB (no percussion), cancelled if no breath arrives within 4 min. Bars 1–14 trace verified commits/pushes/releases (pentatonic, ≤ 4 notes/bar, ≤ 2-step leaps); bars 15–16 end on the plagal tag or held degree-2 suspension if an error stays open. Checked by `scripts/audio/lib/evensong-grammar.mjs`; manual 10-day check: `node scripts/audio/evensong-harness.mjs --synthetic --days 10 --out-dir <dir>`.

## Validation

Run `npm run verify:render` (add `-- --sound` for top-bar/audio), then verify on the maintained server: cross-mode selection, Activity Panel close clearing World follow, building/agent switching, mode switch with panel open, and bounded `/api/session-detail(s)` polling.
