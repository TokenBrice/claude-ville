# ClaudeVille Changelog

---

## v0.86.3 — *The Sovereign Pantheon* · Dec 31, 2026

Replaces the palette-shifted Global Chief of Staff with a bespoke PixelLab character model—*The Sovereign of the Celestial Scales*—and introduces three dedicated grounded Project Chief of Staff hero models for `pharos-watch`, `hobotnica`, and `claude-ville` alongside coordinated Hobotnica workdir, cold-start lineage, and `/api/portrait` routing fixes across WebGPU, WebGL2, Canvas 2D, and HTTP portraits.

- **Bespoke Global Chief of Staff — *The Sovereign of the Celestial Scales* (`agent.gemini.neon.sovereign`).**
  - Adds a natively authored 8-direction `sheet.png` (`736×920`), full 14-group `actions.png` (`736×5060`), `glass-rune` material/emissive/occluder sidecars, and 64×64 reactive portrait trio (`portrait{,.alert,.celebrate}.png`) dressed in alabaster-ivory and imperial-crimson cathedral vestments with a golden visor-diadem and solar astrolabe medallion.
  - Upgrades `overlay.cos.neon.wings.global.png` (+ `.emissive.png`) to an `84×64` bilaterally symmetric Celestial Golden Libra Scales & Sunburst Arch weighing multi-faction agent crystals, retires the runtime Sovereign OKLab LUT plumbing (`PaletteSwap.js`, `AgentLayerRecords.js`, `Compositor.js`, `AgentSprite.js`, `AvatarCanvas.js`, `portraitRenderer.js`) and separate floating `cosCrownStamp`, and preserves physical levitation, golden updraft, and the 8-point Crimson-Gold Starburst Dais.
- **Three bespoke Repo Project Chief of Staff models (grounded hero tier).**
  - **`pharos-watch` → `agent.gemini.neon.pharos` (*Harbor Vigilant*):** Deep-navy and ivory naval officer's greatcoat with brass epaulettes and spyglass monocle, paired with a `60×48` wingless brass nautical helm & amber beacon overlay (`overlay.cos.neon.wings.pharos`) and navy-amber tide-compass ground dais.
  - **`hobotnica` → `agent.gemini.neon.hobotnica` (*Kraken-Cloak Weaver*):** 2-armed abyssal-violet armored mage-robes with silver octopus chest clasp and nautilus diadem, paired with a `64×48` 4-tendril bioluminescent cyan-violet spectral tentacles overlay (`overlay.cos.neon.wings.hobotnica`) and ripple-rune ground dais.
  - **`claude-ville` → `agent.gemini.neon.claudeville` (*Bardcore Chronicler*):** Royal-burgundy velvet doublet, emerald cavalier shoulder-cape, and warm Chronicle chest crest, paired with a `64×48` crescent halo of illuminated parchment pages & golden eighth-notes (`overlay.cos.neon.wings.claudeville`) and parchment compass ground dais.
  - Adds a shared `chiefOfStaffRepoKey` helper in `ModelVisualIdentity.js` (keeping default `agent.gemini.neon` + cyan Prism-Wings for all other repos), registers all four bespoke models in `POLICY_SPRITE_IDS`, `ChronicleStoryCompiler.js`, `anchors.json`, `roster-palettes.json`, `author-roster-channels.mjs`, and `manifest.yaml` (`assetVersion: "2026-12-31-cos-pantheon"`), and expands `?sim=1&scenario=chief-of-staff` to showcase the full 6-hero Pantheon.
- **Coordinated Hobotnica workdir, cold-start lineage, and `/api/portrait` bridge fixes.**
  - Prefers authoritative Hobotnica `entry.cwd` over `read_file`-inferred `disk.project` in `claudeville/adapters/hobotnicaPush.js`, keeping `mergeWorkingSets`, `repoRoot`, and `worktree` aligned.
  - Preserves SQLite `row.threadId` on `session.hobotnica.threadId` and schema-safely resolves `worktree_path` / `workspace_root` in `claudeville/adapters/lib/t3Lineage.js`, `t3StateDb.js`, and `claudeville/adapters/index.js` so idle cold-start roots stay pinned to their true project.
  - Adds optional `project` (with `repoRoot` fallback) query parameter support on `/api/portrait` in `claudeville/server/portraitRoutes.js`, `claudeville/services/portraitRenderer.js`, and `docs/local-api.md` with repo-keyed LRU caching and ETags, backed by expanded tests in `chief-of-staff-{recognition,world,ui}.test.mjs` and `portrait-renderer.test.mjs`.

---

## v0.86.2 — *The Solar Ascendant* · Dec 31, 2026

Elevates the Global Chief of Staff from hero to unmistakable superhero across crowded cities and night scenes while keeping Project Chief of Staff's cool obsidian-and-cyan Prism-Wings intact—introducing a zero-draw-call Sovereign Alabaster-Gold livery, a unified 76×58 all-gold seraphic wing and sunburst-halo regalia, physical levitation with crisp vertical gold updraft lines, and an 8-point Imperial Crimson & Burnished-Gold Starburst Command Dais across WebGPU, WebGL2, Canvas 2D, and `/api/portrait`.

- **Sovereign Alabaster-Gold livery & zero-cyan portrait parity.**
  - Adds `shiftSovereignLiveryRgb`, `applySovereignLivery`, `shiftSovereignEmissiveRgb`, and `applySovereignEmissive` in `PaletteSwap.js`, wired through `AgentLayerRecords.js`, `Compositor.js`, `AgentSprite.js`, `AvatarCanvas.js`, and `portraitRenderer.js` (`{ sovereign }`) to dress Global Chief of Staff Neon in radiant alabaster-ivory and burnished imperial gold with deep-azure inner cape shadows while preserving dark ink outlines, skin, eyes, and silver-white hair and remapping both albedo and `.emissive.png` channels from cyan to warm solar gold.
  - Updates Global CoS portrait accents (`chiefOfStaffPortraitAccent`) and the selected signature clasp to pure imperial gold and starlight-ivory so zero cyan pixels remain across World, Dashboard, Sidebar, Activity Panel, and `/api/portrait`.
- **All-gold seraphic wings, sunburst halo, and pure-gold sovereign crown.**
  - Replaces `overlay.cos.neon.wings.global.png` and its `.emissive.png` sidecar with a pixel-locked, bilaterally symmetric `76×58` 4-tier imperial-gold and starlight-white seraphic wing pair integrated with a concentric golden sunburst halo and flanking star-sparks (`11` colors, non-emissive `#060402` keyline, zero new art-budget allowlist entries) and bumps `style.assetVersion` in `manifest.yaml` to `"2026-12-31-global-cos-solar-ascendant"`.
  - Updates `ChiefOfStaffRegalia.js` (`GLOBAL_WING` fallback and 17×11 3-gem Sovereign Crown Crest) to pure burnished gold and starlight-ivory while keeping `overlay.cos.neon.wings.project` untouched.
- **Physical levitation, golden updraft bridge, and 8-point Crimson-Gold Starburst Dais.**
  - Physically lifts Global CoS `7 px` above the flagstones in `AgentDrawPhases.js` and `AgentSprite.js` (`+1 px` seeded slow-band float, static `7 px` under reduced motion, dropping cleanly to `0` when seated, ground-sitting in distress, or departed) while keeping contact shadows, ground marks, rings, and nameplates planted and elevating `contentTopY`, hit boxes, x-ray silhouettes, and head anchors together.
  - Adds a crisp 3-frame stepped vertical warm-gold and starlight updraft bridge (`cosUpdraftStamp`, with `__cvEmissive` companion and static reduced-motion frame) connecting the grounded dais to the hovering boots across WebGPU, WebGL2, and Canvas 2D.
  - Replaces Global CoS's floor mark (`cosDaisStamp('global')` in `AgentGroundMarks.js`) with an 8-point Imperial Crimson (`clothCrimson`) and Burnished-Gold (`trimGold`) Starburst Command Dais nested strictly inside Tier-A urgent status and selection rings with full nameplate clearance, paired with a warm Imperial Gold V5 dusk/night ground light pool (`WorldLightSources.js`) and expanded tests in `chief-of-staff-{world,ui}.test.mjs`.

---

## v0.86.1 — *The Winged Sovereign* · Dec 31, 2026

Brings dedicated hero-unit visuals and dual-path Hobotnica recognition for Project and Global Chief of Staff Neon agents—distinguishing command threads at a glance across World mode (WebGPU, WebGL2, and Canvas 2D), Dashboard, Sidebar, Activity Panel, Search, and `/api/portrait` with unfurled crystalline Prism-Wings, a floating Sovereign Crown Crest, underfoot Runic Command Daises, and subtle night command glow.

- **Dual-path Hobotnica Chief of Staff recognition (`chiefOfStaffScope`).**
  - Ingests and normalizes `chiefOfStaffScope` (`'project' | 'global' | null`, also accepting `cosScope`) across `hobotnica-telemetry.v1` snapshots, deltas, disk overlays, and synthetic sessions in `claudeville/adapters/hobotnicaPush.js`.
  - Adds schema-safe SQLite cold-start extraction in `claudeville/adapters/lib/t3Lineage.js` (`orchestration_v2_projection_threads`, checking both `chief_of_staff_scope` and `payload_json`) and lead-state enrichment in `claudeville/adapters/index.js` with live-push precedence, locked-DB scope retention, and clean propagation across WebSocket snapshots, v2 deltas, remote peer sync, `AgentManager.js`, and `Agent.js` (`isChiefOfStaff`, `isProjectChiefOfStaff`, `isGlobalChiefOfStaff`).
  - Documents optional `chiefOfStaffScope` telemetry and portrait query hints in `docs/local-api.md` and `claudeville/adapters/README.md`.
- **Option 4 World visuals: Unfurled Prism-Wings, Sovereign Crown Crest, and Runic Command Dais.**
  - Authors pixel-locked `overlay.cos.neon.wings.project.png` (`60×44`, silver-mounted electric-cyan crystalline wings) and `overlay.cos.neon.wings.global.png` (`68×50`, multi-tiered burnished-gold & electric-cyan seraphic wings) with non-emissive `#060402` keylines and `.emissive.png` sidecars under `statusOverlays` in `manifest.yaml`, bumping `assetVersion` to `"2026-12-31-cos-prism-wings"` with zero new art-budget allowlist entries.
  - Adds `ChiefOfStaffRegalia.js` and wires full WebGPU, WebGL2, and Canvas 2D parity across `AgentSprite.js`, `AgentDrawPhases.js`, and `AgentGpuOverlayRenderer.js`: Layer 1 shoulder-tracked Prism-Wings (`anchors.json` head-lean tracking across all 8 directions and 14 action strips), Layer 3 3-gem burnished-gold & cyan Sovereign Crown Crest for Global CoS (cleanly replacing `NeonEffortPrism` while Project CoS keeps its prism centered in the upper wing notch), seeded 1-texel hover with static reduced-motion fallback, 1:1 crowd-LOD preservation, overview impostor role pips, and elevated Neon `emissiveGate` floors.
  - Adds cached pixel-crisp `cosDaisStamp` ground marks in `AgentGroundMarks.js` (cyan geometric diamond-circle rune for Project CoS; twin-ring burnished-gold & cyan cardinal-crystal dais for Global CoS) nested cleanly inside Tier-A attention and selection rings with full nameplate clearance, plus static V5 dusk/night hero light pools in `WorldLightSources.js`.
- **Neon body pinning, UI chrome, portraits, and simulation showcase.**
  - Pins CoS Neon sessions to `agent.gemini.neon` (Prism-Arc Sovereign) in `ModelVisualIdentity.js` and adds Chief of Staff badges, hero accents, and search terms across `WorldHoverPlate.js`, `Sidebar.js`, `DashboardRenderer.js`, `ActivityPanel.js`, `SearchIndex.js`, `AvatarCanvas.js`, `portraitRoutes.js`, and `portraitRenderer.js`.
  - Adds the `?sim=1&scenario=chief-of-staff` Command Plaza lineup scenario in `WorldScenarios.js` alongside 40 new tests in `chief-of-staff-{recognition,world,ui}.test.mjs`.

---

## v0.86.0 — *The Quiet Hearth* · Dec 31, 2026

A deep GPU efficiency, frame-pacing, and WebGPU reliability overhaul engineered for large desktop viewports—cutting half-screen (`2506×1396`, 24 agents, night, Frontier on) WebGPU GPU duty from 26.1% to 13.3% at Zoom 1 and from 35.6% to 8.0% at Zoom 2 (and slashing WebGL2 ANGLE-GL fallback frame times 3.3–3.5×) while eliminating silent 24-hour WebGPU lockouts, fixing 240 Hz `rAF` sleep-reset spins, collapsing draw batches by 60%, and adding 9-span WebGPU telemetry, a P-state-aware GPU-duty controller, and a budget-gated 10 Hz lit-ground cache.

- **WebGPU reliability, recovery, and fallback visibility.**
  - Replaces the 24-hour WebGPU failure cache with a versioned v2 `WebGpuOutcomeStore` (`6 h` TTL, discarding legacy v0.85 records), writes a `cv-webgpu-ready` marker after the first presented WebGPU frame, and suppresses failure caching when previously ready or within 10 minutes of a GPU-process crash reload.
  - Adds bounded 3× startup retries (`250 / 1000 / 3000 ms`) for transient failures (`Instance dropped`, `popErrorScope`, device loss), races pipeline compilation against `device.lost`, and runs background in-place WebGPU re-probing (`60 s → 5 m → 15 m → 30 m`) on WebGL2 or Canvas fallback (and immediately after stale-generation drops) with off-frame terrain baking before hot-swapping back.
  - Mitigates overlapping EGL/Vulkan boot crashes via direct WebGPU boot when previously ready (guarded by a `sessionStorage['cv-webgpu-boot']` crash sentinel) and delayed WebGL2 disposal (`3` presented frames + `onSubmittedWorkDone`, capped at `1–5 s`), while preserving the two-crash-in-two-minutes Canvas safety lock.
  - Adds a desktop-only `WEBGL2` / `CANVAS` fallback badge (`#worldBackendNote`, hidden on `/m/` and `/strip/`) driven by `EVENTS.WORLD_BACKEND` so silent fallback never goes unnoticed.
- **Frame pacing, occluded 2D bypass, and Zoom ≥ 2 texel-exact FX scaling.**
  - Fixes `FramePacing.js` clearing measured 240 Hz refresh periods after every sleep (retaining estimates across normal sleeps for `8 s` with resize/DPR/late-wake invalidation) and adds 60/30/20 fps pacing: normal working and idle walkers step at 30 fps ambient, unfocused visible tabs pace at 20 fps with bounded simulation jitter repayment, and urgent runs, fast Harbor hulls, camera flights, pointer input, comets, strikes, and Chronicle moments wake immediately to 60 fps.
  - Bypasses `#worldCanvas` 2D backdrop painting and hides the occluded canvas (`opacity: 0` via a detached 1×1 context) after two consecutive covered non-held GPU frames, narrows Frontier `GpuFrameReuse` vetoes, and upgrades the WebGPU bind-group cache to O(1) frame-stamped trimming (`MAX_BATCH_BIND_GROUPS = 2048`, zero misses/evictions).
  - Enables automatic integer `1/zoom` texel-exact FX scaling when settled at integer `zoom >= 2` (`2466×1352 → 1234×677` at Zoom 2, freeing ~31.3 MiB of scene and bloom VRAM) with phase-aligned padding, constant backing across idle drift, crisp native `#worldOverlayCanvas` overlays, and `?fxScale=native` / `?fxScale=duty` switches across WebGPU and WebGL2 (`CanvasBudget.js`, `GpuFrameState.js`, `WorldCanvasHost.js`, WGSL/GLSL).
- **Pixel-identical terrain, semantics, lighting, and shader specialization.**
  - Adds a conservative `16×16` terrain occupancy mask in `GpuSceneBuilder.terrainPlaneTexture()` (`70.6%` anchor rejection, zero missed terrace/wall/water candidates across 6.55M probes) uploaded in `BatchUniforms` without modifying `SurfaceProjection.js` or cached terrain bake digests.
  - Crops retained `ground:semantics` emission to painted rectangles on native backing, splits clustered light tiles into sparse 24-bit ground and water receiver masks with sequential union pair caching for upright sprites, adds squared-distance early light rejection and hoisted `length(toReceiver)`, and defers 5-tap ground micro-relief until sunlit or lit by a surviving local lamp.
  - Specializes `terrain` and `sprite` scene shaders in both WGSL and WebGL2 GLSL, stripping unreachable branches, avoiding redundant `group0` switches on specialized terrain, and cutting WebGL2 ANGLE-GL fallback frame times from `34.1 → 10.4 ms` at Zoom 1 and `12.4 → 3.5 ms` at Zoom 2 while keeping strict WebGPU/WebGL2 pixel parity.
- **Batch collapse, overlay optimization, 9-span telemetry, GPU-duty controller, and lit-ground cache.**
  - Emits unsliced buildings on WebGPU `surfaceDepth` (with runtime alpha certification across all 9 buildings, a synchronous `surfaceDepthReady` latch with Canvas-rescue fallback, and depth-tested attribution capture) plus zero-VRAM 32-batch look-back merging for disjoint world rects—cutting draw batches from `711 → 287` at Zoom 1 and `614 → 247` at Zoom 2 (`−60%`)—and eliminates per-frame spreads in `emitAgentRecords`.
  - Adds `OverlayDirtyTracker.js` (bounded finite text shadows, full-extent cooldown backoff, and context-loss restore safety), zero-allocation `BuildingLabels.js` placement memoization (100 ms still refresh, immediate overlap invalidation, and World Ash bounds tracking), and routine `OverlaySlotPlanner.js` slot throttling while keeping attention plates live every frame.
  - Expands WebGPU pass timing from 4 to 9 spans (`wind`, `ripples`, `scene0`, `mirror`, `water`, `overWater`, `shafts`, `bloom`, `present`; `GPU_TIMER_EVERY = 5`, deleting the empty compute marker pass), adds batch-split and bind-group diagnostics, adds `--mode=half-screen` and `CLAUDEVILLE_DISABLE_GANESH_VULKAN=1` to the benchmark and Chromium helpers, and records RTX 5070 Ti bloom calibration in `GpuEffectBudget.js`.
  - Adds `createGpuDutyController` (`PostFxLadder.js`) with NVIDIA P-state clock normalization, clock-normalized frame-time gain tracking, anti-flap hysteresis, and relapse backoff (`pace30 → zoomScale → terrainCadence → effects` floored at `REDUCED`, report-only on Apple adapters, configurable via `?gpuDuty=0|1|report`), alongside a budget-gated 10 Hz WebGPU lit-ground cache (`LitGroundCache.js`, `?terrainCache=auto|1|0`) with timestamped `lit-ground-restore` passes, primitive invalidation snapshots, and a strict 4 MiB VRAM reserve under the 256 MiB desktop cap.

---

## v0.85.1 — *The Northern Envoy* · Dec 31, 2026

Brings opt-in loopback remote peer sync into ClaudeVille so AI coding sessions running on another machine (such as an offloaded Mac over a local SSH tunnel) stream live into a single village—arriving through the Portal in frost-silver Northern Envoy Livery with night-only moon-silver lanterns, cool moonlight pools, underfoot Portal compass sigils, and dedicated host chrome across the TopBar, Sidebar, Dashboard, and Activity Panel.

- **Opt-in loopback remote peer sync (`~/.claudeville/peers.json`).**
  - Adds `claudeville/services/peerSync.js` to stream live sessions from configured loopback peer servers (`127.0.0.1` / `::1`) over WebSocket with automatic HTTP polling fallback, reconnect backoff, session ID namespacing (`peer:<peerId>:<sessionId>`), host provenance metadata (`host: { id, label, remote: true }`), and read-only remote transcript/history proxying.
  - Integrates peer sessions into `watchManager.js` snapshots, WebSocket deltas, `/api/sessions`, `/api/perf`, and `spendJournal.js` daily spend tracking with zero runtime impact when no `peers.json` is configured.
  - Surfaces remote host provenance in `ActivityPanel.js` while guarding local-only filesystem and external-focus actions on remote agents.
- **Native World visuals: Northern Envoy Livery & night-only Portal cues.**
  - Recolors remote peer villagers via an always-on OKLab **Northern Envoy Livery** (`PaletteSwap.js`, `AgentLayerRecords.js`, `Compositor.js`, `AgentSprite.js`, `AgentDrawPhases.js`, `AvatarCanvas.js`), shifting cloaks, hoods, pointed hats, and armor plate into cohesive frost-silver and glacier-blue across WebGPU, WebGL2, 0.5× Crowd LOD, Canvas 2D, action strips, and Sidebar/Dashboard/Activity Panel portraits while preserving dark outlines, warm skin tones, gilded gold/brass accents, and explicit Claude Code team trim sashes.
  - Adds night-only Portal-forged cues (`CarriedLantern.js`, `WorldLightSources.js`, `AgentGroundMarks.js`): a moon-silver carried lantern (`carriedLanternStamp('moon')`) casting a cool glacier-cyan moonlight pool (`#8ad2ee`) alongside a 1-texel foreshortened 4-point Portal compass sigil hugging the contact shadow at dusk/night and disappearing completely in daylight.
  - Routes remote peer arrivals through the village Portal (`CrowdStepper.js`, `IsometricRenderer.js`) and adds a silver-blue envoy crest to zoomed-out overview impostors.
- **Host chrome, macro counts, search, and Dashboard filters.**
  - Adds a conditional macro remote count chip (`N / MAC`, or `N / REMOTE` with multiple peers) to `TopBar.js` with click-to-frame camera targeting and per-host tooltip breakdown, hidden when no remote agents are present.
  - Adds host pills to `Sidebar.js` project headers and agent rows, `DashboardRenderer.js` project sections, rows, and Needs Action call cards (with `Local` and per-host filter chips and remote `Open in Hobotnica` suppression), `WorldHoverPlate.js` hover plates, and `SearchIndex.js` host search (`mac`, peer id, `remote`).

---

## v0.85.0 — *The Minstrel's Revel* · Dec 30, 2026

Expands the Town Band's procedural soundtrack from 19 to 40 standalone pieces across Day and Night and introduces 5-tier activity-reactive musical scaling that grows smoothly from calm all-day melodies into driving medieval tavern-revel and midnight-bardcore anthems as the village scales toward 70–100+ active agents—alongside a Git shell-parser reconciliation fix and a refreshed server startup village banner.

- **40-piece adaptive Town Band songbook & bardcore instrumentation.**
  - Expands `BgmSongbook` from 19 to 40 pieces (`21` Day / `19` Night) with 100% unique `(lead, counter, engine)` trios across both families, adding 10 Day pieces (`sunlitMeadow`, `bellwetherFair`, `copperForge`, `harborHornpipe`, `hearthstoneStomp`, `crownAndTankard`, `blacksmithsGallop`, `ironBanner`, `guildhallRevel`, `anvilReel`) and 11 Night pieces (`candlemasWaltz`, `nightwatchMarch`, `moonlitJig`, `shadowspireReel`, `frostfireDance`, `witchingHour`, `lanternGallop`, `obsidianTavern`, `starboundVigil`, `emberStomp`, `watchfireRevel`).
  - Enriches all 19 existing pieces with `energy` windows and 95 authored `bass` and `counterNotes` variant pairs without altering canonical melodies, ensuring zero identical renditions return within an hour across full 8-hour workday sessions.
  - Adds 6 procedural Web Audio instruments (`hurdyGurdy`, `shawm`, `cittern`, `bodhran`, `stomp`, and >6 kHz `tambourine`) within the 10 MiB `SampleBank` music budget, 4 rhythmic comp engines (`strum`, `chug`, `gallop`, `dronePulse`), multi-voice `tavernStomp` and `midnightPulse` grooves, and high-energy minor Day keys (`keyAllowed`) while preserving urgent-bell loudness, spectral presence margins, and limiter gain-reduction budgets.
- **5-tier activity intensity scaling & Settings control.**
  - Scales both Day and Night playlists across 5 activity tiers (`T0..T4`, entering at `0/3/10/30/70` and exiting at `0/2/8/24/56` audible working agents) with asymmetric hysteresis (`10 s` up, `4 s` with a 4-bar chunk cut on ≥2-tier surges, `60 s` down, `30 s` into `T0`), continuous tier-filtered shuffle-bag rotation, and storm percussion retention at `tier >= 3`.
  - Removes the `actionable > 0 → light` band clamp so a single waiting agent never collapses high-energy music (keeping deceptive cadences, −2 dB `ATTENTION_DB`, and urgent bells intact) and centers `BGM_LEVEL` at `0.84` (−31.6 LUFS-I busy Town Band).
  - Adds **Band energy** (`Follows the village` / `Always calm`, `claudeville.sound.energy`) under Settings → *More sound options* with no additional top-bar chrome, plus `--pieces` and `--shard i/n` stem-matrix filters in `scripts/audio/probe.mjs`.
- **Git reconciliation fix & server CLI polish.**
  - Fixes a `ReferenceError` (`commandWordIndex is not defined`) in `claudeville/adapters/lib/gitShellParser.js` (`commitSubjectFromCommand`) by using `parseCommandPrefix(tokens).start` and heredoc-aware command length limits, resolving WebSocket snapshot and session-refresh failures during unpushed commit reconciliation.
  - Replaces the server startup banner in `claudeville/server.js` with a 66-column medieval village skyline, single-line pixel-block `CLAUDE VILLE` wordmark, live version, `by TokenBrice` credit, and TTY/NO_COLOR-aware ANSI 256-color styling.

---

## v0.84.0 — *The Mason's Plumbline* · Dec 29, 2026

An end-to-end architecture, correctness, tooling, and streamlining campaign across the server, all ten provider adapters, World and Dashboard renderers, audio, CI, and documentation—cutting more than 44,500 net lines across 779 files while preserving zero runtime dependencies, zero build steps, and full visual and behavioral parity.

- **Architecture, monolith splits, and single-authority contracts.**
  - Breaks up the largest frontend, server, and adapter monoliths into cohesive, acyclic modules: `HarborTraffic` (`8,111 → 1,687` lines across 4 focused modules), `GpuWorldRenderer` (`7,466 → 2,510` lines with shared `GpuWorldRendererShared`, `GpuAgentAtlas`, `GpuWgpuUtils`, verbatim `gpu/glsl/*.js`, lazy WebGL2 loading, and `WorldLookConstants`), `IsometricRenderer` (`7,242 → 3,872` lines with `WorldLifecycle` and `CameraDirector` splits), `CanvasWaterState` (`5,486 → 1,574` lines), `AgentSprite` (`6,261 → 4,331` lines with `AgentRenderCaches`), `claude.js` (`5,143 → 2,603` lines), `ActivityPanel` (`4,756 → 2,141` lines), `DashboardRenderer` (`4,170 → 3,154` lines), `App.js` (`3,143 → 1,994` lines), `codex.js` (`2,856 → 1,101` lines), `TopBar` (`2,489 → 1,203` lines with a shared popover controller), `usageQuota.js` (`1,455 → 159` lines under `services/quota/`), `SlotAuction`, `CoastField`/`Ground{Inputs,Decals,Winter}`, and `watchTopology.js`.
  - Collapses all 566 single-line `.call(this)` forwarding shims via a shared collision-checked `installDelegateMethods` helper (backed by a CI guard), burns `sharedToCharacterMode` layer violations down from 23 to 10, unifies provider identities and aliases in `adapters/lib/providerIdentity.js`, unifies `TokenUsage` 1-hour cache normalization across server and browser, makes `manifest.yaml` the sole building material/light/emitter authority, retires `palettes.yaml`, and makes `anchors.json` the sole hand-authored `wristR` authority.
- **Runtime correctness, billing, durability, and security.**
  - Fixes mixed-model daily spend overcounting (per-model `byModel` delta baselines in `SpendLedger`), adds merge-safe transactional cross-tab persistence via `ChronicleStore.updateMeta`, hardens residency publication (`acknowledgePublished`) and quota shutdown/ordering, eliminates `hookRedaction` ReDoS and oversized-JSONL silent truncation (32 MiB bounded `fileCursor.js`), speeds up OpenCode active discovery with a non-correlated CTE query, blocks static HTTP serving of source Markdown (returning `404` while serving `/CHANGELOG.md` through the changelog handler), and closes `Modal.js` `innerHTML` usage with a static CI ban.
  - Fixes `CoastBake` off-frame restage live-canvas destruction, bounded lazy WebGL2 boot recovery, `AudioEngine` hidden-tab wake coordination and TDZ races, `PostFxLadder` zero-allocation samples, and `AvatarCanvas` null-safety and pixel-silhouette fallback.
- **Adapters, UI polish, camera, Harbor, and atmosphere.**
  - Retires legacy `~/.kimi/` storage (tail-bounded Kimi Code `~/.kimi-code/` index reads preferring the newest row), prefers task titles over CLI profiles in Grok (single-line, 80-char bounded) and OpenCode (filtering generated `New session - …` placeholders), preserves server-validated Antigravity transcript pending questions end-to-end into the browser UI, and maps Gemini CLI and Kimi Code native tools cleanly in `ToolIdentity`.
  - Clarifies the Illuminator's personalized Gemini disclosure and persists explicit Strict Zero-PII selection, suppresses empty-village tours and idle drift in `FREE` camera mode (canceling in-flight system glides), makes lens-clipped Inspection Glass plate twins clickable without sticking compact chips on close, caps hybrid Canvas `PostFx` at `MINIMAL`, quiets resting Mine `mining` dust while preserving banked Forge embers, reserves collision-free Harbor PR berths with roadstead queuing and cancellation cleanup, rejects disconnected Harbor routes and cap-folds 150+ distinct repositories to 72 hulls, cuts `NightSky` sheet rebakes from 224 to 13 per night with deterministic meteor rollback, restores guild quill outlines and smooth light-grade mark tints, retires `Chronicler.js` and 9 unshipped particle motifs, and extends solar eclipses through 2035.
- **Agent tooling, CI, release safety, visual QA, and docs.**
  - Splits CI into `static-and-assets`, 4-Node `runtime`, `browser-boot`, and `tag-parity` (enforcing green `main` CI before tagging), adds adaptive change-scoped `npm run test:focused`, hardens `.claude/settings.json` hooks and Bash destructive-command guards, exposes `.agents/skills/`, adds root `.ignore` and `@AGENTS.md`, retires obsolete benchmark/terrain/audio-harness scripts, drops uncompared golden debug PNGs (`36.7 MB → 9.4 MB`), archives `v0.1.0`–`v0.69.x` into `docs/changelog-archive.md`, compresses the top onboarding READMEs (World README `351 KB → 32 KB`), and refreshes all WebGPU goldens and README screenshots.

---

## v0.83.0 — *The Swiftstride March* · Dec 27, 2026

A ground-up performance overhaul engineered so the village stays responsive, cool, and alert even when hundreds of active agents are moving under heavy host load. Every subsystem from server watchers, SQLite residency, and WebSocket transport through Harbor layout, crowd routing, WebGPU/WebGL2 shaders, audio idle suspension, and sprite memory reclaim is restructured to eliminate freeze spirals, cache cliffs, and multi-second stalls—lifting 500-agent, 46-model hardware WebGPU rendering from ~0.4 fps to 18.2 fps (8.49 ms GPU frame time) and cutting core server, Harbor, and crowd hotspots by 10×–400× without sacrificing urgent alerts or throttling unfocused windows.

- **Server transport, watchers, adapters, and Git enrichment.**
  - Replaces the 1 MiB WebSocket disconnect cliff with an adaptive v2 patch ceiling (64 KiB–1 MiB) and 4 MiB soft / 16 MiB hard backpressure limits with a 30 s stall cap, preventing slow-tab disconnect/reconnect scan spirals while preserving immediate delivery for waiting and error transitions.
  - Scopes file-watcher invalidations per provider with git-only bypasses, throttles routine overlay broadcasts to 250–750 ms (while keeping urgent approvals/errors immediate), eliminates quadratic regex backtracking in `gitShellParser.js` (`944 ms → 3.7 ms`), protects live approvals/waits under hook and Hobotnica push caps, and fixes T3/Hobotnica SQLite WAL fan-out and `SQLITE_BUSY` retry storms.
  - Raises Codex, Claude, OpenCode, and Antigravity session caches past 256-session cliffs with active-pass protection and bounded WAL/tail reads, stabilizes `gitWorker` project fingerprints and confirmed-scan evidence across late pushes, caches portrait metadata with a 512-entry LRU, skips disabled ingest hooks before spawning Node, adds a 1,024-byte `gzipResponse` floor honoring `identity;q=0`, and hardens `illuminatorService` caches with live `statSync` validation and pre-dispatch key rechecks.
- **World rendering, GPU pacing, shaders, and asset memory.**
  - Adds a 2-submit in-flight cap on WebGPU with skipped-interval pacing accumulation and explicit capture bypass, raises the GPU palette LUT to 1,024 rows (`248 → 0` overflows at 500 agents), fixes PostFX ladder miss tracking and WebGL2/WebGPU device-loss recovery with exponential backoff (1/4/12 s → WebGL2) and hold-frame stability, and keeps unfocused windows unthrottled with a 30 fps floor.
  - Eliminates multi-second Harbor layout stalls (`1,021 ms → 24.9 ms` initial; `481 ms → 1.17 ms` maintenance) with structural caching and >36 single-commit convoy folding per repository, adds 1-sheet/frame crowd LOD baking across all 46 models, bounds concurrent image decodes (4 at once) with pre-fetch strip byte reservation (`653 MiB → 156 MiB` peak), caps lamp shadow casters (24) and attention lights (48/32/16 with fixture reservation), trims WebGPU `MINIMAL` passes (`5 → 2`) and depth stores, moves bloom to 4-tap bilinear sampling with rain/open-sea WGSL early-outs, and widens `GroundCueRecords` dot runs to 8-bit 256 bands bounded by `maxTextureSize`.
  - Reclaims volatile memory cleanly on dismiss, hide, and World→Dashboard suspension: 1-byte Compositor base alpha masks with hat canvas release, 4K Council scrim reclaim, pooled lamp-cast content-rect GPU cropping and `_groundMarkMemo` release, foliage/ground/wall cache eviction, and horizon-clipped `WorldFrameRenderer` backdrops.
- **Crowd simulation, application state, UI, and audio.**
  - Speeds up high-N crowd and village simulation: `VisitTileAllocator` spiral cursor (`112 ms → 0.69 ms` retries), `CouncilRing` viewport culling & 80-cord cap (`32.1 ms → 2.7 ms`), spatial ally-nod queries & staggered slow passes in `IsometricRenderer`, `WorldInput` `ResizeObserver` bounds & `_drawables` picking, `BuildingSprite`/`TaskboardBoardModel` memoization, 512-slot `BehaviorTelemetry`, and cached `HomeDistrict` tool classification.
  - Eliminates client-side startup and state cliffs: async non-blocking provider boot and lazy Dashboard mounting, `GeneratedNameStore` in-memory storage index (`258,501 → 1` `getItem` calls at N=500) with ref-counted `'storage'` listener teardown, O(1) `RepoColor` lookup (`374 ms → 1.5 ms`), O(1) `ChronicleLoom` error counting and batched Chronicle writes, `OutcomeSignalService` and `AgentManager` verified-outcome dedupe bounds (`600 → 0` duplicates), `MoodService` `nextEventAt` scheduling, `Toast` burst coalescing with mid-burst rename sync, `WorldHoverPlate` fallback resize measurement, and `TabWriteLease` live-claim checks.
  - Suspends silent `AudioEngine` contexts after 10 s of idle silence (resuming transparently on cues with rejected-wake recovery and prewarm/off race reconciliation) and caches `SpeakerLease.poll()` between heartbeats while preserving 6 s crash failover.
- **Benchmarks and verification.**
  - Adds the 15-probe N=500 stress suite (`scripts/smoke/nfs-benchmark.mjs`), N=100/300/500 46-model and device-loss scenarios in `scripts/smoke/world-fps-benchmark.mjs`, `roofWeatherPending` capture fencing in `scripts/visual/capture.mjs`, and dedicated regression suites across transport, adapters, Harbor, allocators, GPU lights/atlases, audio idle suspend, memory reclaim, and lifecycle hygiene.

---

## v0.82.0 — *The Lanternwright's Polish* · Dec 26, 2026

A comprehensive hardening, visual craft, performance, and data-correctness pass across the whole village. Non-Harbor water reflections, moving sea cloud shadows, inside-scene Surface Relief, and all 60 misaligned character strip frames are restored; zoomed-in building cutaways are cleanly removed in favor of crisp exterior landmarks and the interactive Building Sheet; and server deltas, multi-provider adapters, spend/quota math, audio routing, Dashboard/Chronicle UI, and CI/art/visual QA gates are tightened end to end.

- **Visual world, lighting, water, and seasons.**
  - Restores baked water reflections outside the Harbor's live planar mask on WebGPU Frontier (bridges, sea stacks, limestone arch, tidal arcade, and canal banks), restores moving cloud shadows over the sea, fixes swell crest indexing and deck foam contacts, registers the Archive's three elevated spring pools, and unlocks the Central River Bridge's seasonal hanging gardens.
  - Moves WebGPU Surface Relief inside scene lighting (preserving the waiting-candle ceiling, lit windows, fog, and puddles), ports zero-VRAM ground micro-relief to WebGL2 (controllable in Settings), fixes golden-hour `sunLiftGraded` and terrain shade-face contrast, fixes P3/HDR sky-bound bloom, removes Frontier concealed-lamp bleed and Group 0 bind-group thrash, unblocks the reduced-motion GPU quality ladder, and aligns WebGPU/WebGL2 translucent sun-trail parity to 100%.
  - Gives Lantern Night a true full moon with correctly oriented waning phases, fixes the dusk HSV hue jump, midnight star jump, live twinkle visibility, fixed-height `NightSky`, and Canvas dusk/dawn preimages; brings wall lanterns, braziers, and bridge lanterns into the sequential Lamplighter's Round; and raises landmark shadow blockers and covered-deck lamp clearances.
  - Grounds Real Sky snow, frost, melt, and N/S wind in actual forecast temperature and wind vectors, removes 60 s weather-loop resets and sideways rain jumps, wakes up sunlit winter icicle thaw drips, adds snow caps across coastal quarters and 29 district props, adds winter boot snow-scuff particles, and brings grove/lagoon fauna under the squall and cadence rules.
- **Landmarks, sprites, and memory.**
  - Cleanly removes zoomed-in building cutaway interiors while preserving `OpenFront` Forge/Tavern arch depth sorting, daytime and nighttime `RoomGlass` across all three renderers (including Canvas daytime glass), exterior `ApertureLights`, the interactive Building Sheet, and the Inspection Glass magnifying lens; restores the 6-step green-CI Pharos flash and strike-synced Forge sparks.
  - Repairs all 60 misaligned character strip frames across 10 characters and all 8 facing directions (0 failures across 46 characters / 11,362 authored frames), restores Neon effort prisms on GPU, locks effort regalia and Claude halos to live frames and repaired head anchors, fixes clone palettes and trim swatches, bounds decoded action-strip memory with LRU eviction and larger hat caches, and aligns server `/api/portrait` crops and expressions with the client.
- **Crowd motion, camera, Harbor, and audio.**
  - Fixes strict-mode `_frameTimer` profiling crashes, blocked-step ground leaks, full-seat idle/YOUR MOVE pacing, door-queue wake-up stalls, queue jumping, and seated Tavern chats; refines camera drift handoff, wheel zoom, drag-follow anchors, arrow-key pan, `NEEDS YOU` plate sizing, and `/strip/` promenade tracking; trims swarm `JSON.stringify` and pathfinding work.
  - Speeds up large-repository Git scans (2.4–3.1× faster ref listing, graceful large-diff fallbacks, accurate paused rebases and remote rewinds), tightens shell-parser and `VerifiedOutcome` attribution across compound commands and `gh` actions, fixes worktree-relative `workingSet` collisions, and pins Harbor repo colors and sail states.
  - Fixes hidden-tab Town Band silent bells, wake/resume mute races, 1.5 s Harbor cast-off animation waits, multi-tab speaker leasing and settings sync, headphone stereo narrowing, Release Fanfare tempo and transposition, Evensong 21:00–22:00 arming and Now Playing labels, Firefox envelopes, and high-sample-rate reverb budgets.
- **Server, adapters, residency, spend, and quotas.**
  - Guards rejected WebSocket upgrades against `ECONNRESET` server exits, fixes v2 JSON Patch `undefined` resync storms, carries scan state inside v2 delta envelopes (eliminating duplicate cold scans and scan-flip full-frame spikes), caches gzipped static modules, tames `ENOSPC` watch retries, and flushes daily spend on shutdown.
  - Recovers Codex compaction tokens (previously dropped from `token_count`) and stops Codex backfill tail-cache thrash; surfaces Claude `toolHistory` exit codes and durations, crew cost ordering, and local slash-command handling; eliminates Hobotnica SQLite gap-rescan stalls; and tightens Antigravity, OpenCode, OMP, Grok, Kimi, GLM, and DeepSeek lifecycle and billing accuracy.
  - Isolates Codex and Antigravity per-window `LIMIT` flags so an exhausted 5h window never bleeds onto Weekly, gives 100% Claude Weekly its limit seal, fixes `versionAfter` date-suffix mispricing and adds Haiku >100K long-context pricing, groups worktree spend by repository root, tracks model/rate baselines across model switches, aligns residency/push/hook overlay precedence, and fixes first-turn `MoodService` exhaustion.
- **Desktop chrome, Dashboard, Chronicle, and verification.**
  - Guards blocked browser storage at boot, fixes capture-phase `Escape` modal layering and cross-browser/orphaned tooltips, adds the 8×8 snow witness-clock glyph in the top bar and the World opening card illustration, removes fractional CSS letter-spacing, and tightens `/strip/` chrome and shortcuts.
  - Eliminates O(N²) folded-subagent Dashboard renders, activates reactive Dashboard portraits, makes Causal Waterfall retries and tails evidence-based, fixes Activity Panel narration/stale final messages and Compact Bell Lane FLIP jumps, fixes `PostcardStudio`'s live framing crash and WebGPU Living Postcard readback cost, and restores Chronicle villager silhouettes, full-day Loom seals, and Retold rewind/solar accuracy.
  - Widens `art:gate` feet auditing to all 8 directions (rejecting zero-IoU shifts) with 4-season baked turf and per-portrait Tier-A caps, adds a static Medium Contract Rule 1 source linter, clears all 19 `sprites:validate` cube warnings, requires zero `pageErrors` and valid manifest IDs across all 6 WebGPU/Frontier goldens, adds WebGPU Frontier to `smoke:sun-lift`, expands `truth:check` across local adapters, wires `sprites:check-bakers` and `/strip/` boot into CI, updates documentation and `golden-hours.json`, and refreshes all 6 WebGPU/Frontier goldens.

---

## v0.81.0 — *The Paymaster's Roll* · Dec 24, 2026

Leads that run workflows now show their crew at work: real helper names, how many are done, and what the crew costs. The server keeps its own daily spend totals, so hours with no page open count too. The World opens faster on a cold start, and clicking a NEEDS YOU plate opens the agent it names.

- **Workflow crews.**
  - A Claude lead stays working while its workflow runs, instead of showing **YOUR MOVE**. Helpers that finish or are interrupted no longer linger as busy.
  - Workflow helpers carry their own names, and the Dashboard and sidebar show crew progress such as "28/44 done", with failures.
  - Quitting Claude removes its finished lead at once instead of after 45 minutes. Hobotnica and T3 Code threads still stay until they are settled or expire.
- **Costs.**
  - A lead's Dashboard cost includes its crew, also after helpers have left the list, and uses the same server figure as the Activity Panel.
  - The server keeps 14 days of spend totals in `~/.claudeville/spend.json` and serves them at `GET /api/spend`. The top bar, Spend Map and Chronicle read them, so every tab shows one total for the day.
  - A Chronicle day page lists that day's jobs with their helpers and cost, and exports include them.
  - The quota card adds a pace line when average use would run out before the reset.
  - A model version without a price of its own takes the newest price in its family and is marked as a guess.
- **Attention and input.**
  - Clicking a NEEDS YOU plate or beacon selects and follows its agent. Dragging the map keeps the selection, sideways scrolling no longer zooms, and arrow keys pan unless focus is in a panel.
  - A lead that finishes while no page is open is remembered, within the usual 45-minute and 12-hour limits.
  - An agent that was already flagged raises a new toast when it starts waiting for an answer.
  - Only two agents writing the same file turn a Dashboard row red. The same file written in two worktrees reads "meets at merge".
- **Provider fixes.**
  - GLM threads run by Hobotnica show their tokens, cost and failures again, and an unknown Hobotnica or T3 Code database layout marks the provider as degraded.
  - Gemini reads the newer `.jsonl` session logs.
  - Questions from OMP, OpenCode, Gemini and Grok, and Grok permission prompts, show as NEEDS YOU. OMP, OpenCode and Grok turns that end in an error show as errors.
- **Faster first load.** With no saved terrain, the first World frame took 4.1 seconds at best on the development machine, down from 9.0. Resizing the window during the load no longer freezes the page.
- **Checks.**
  - `npm run truth:check` compares the adapters with real local logs, `npm run smoke:cold-load` times a cold World load, and `npm run verify:browser` groups the browser checks.
  - `verify:render` also captures the World on WebGPU where there is a GPU. CI gains a `browser-boot` job that opens the World, Dashboard and panel on Canvas.
  - Adds coverage for workflow crews, the spend journal, World input, terrain bake versions and the turn states of every adapter.

---

## v0.80.2 — *The Archmage's Brim* · Dec 22, 2026

Claude Opus villagers return to the two female archmage bodies—the pointed wizard hat and the dark hood—and no longer pick up cosmetic crowd helmets or caps.

- **Retire `agent.claude.opus.c` (`47 → 46` roster).** Removes the bareheaded male elder Opus variant from `claudeville/src/config/models.json` (`spriteVariants` across all 8 Opus rows), `models.generated.js`, `manifest.yaml` (`assetVersion: 2026-12-22-retire-opus-c`), `ClaudeEffortHalo.js`, `author-roster-channels.mjs`, `anchors.json`, `roster-palettes.json`, and its 9 sprite/portrait files under `claudeville/assets/sprites/characters/agent.claude.opus.c/`.
- **No cosmetic headgear on Opus.** Both surviving Opus bodies (`agent.claude.opus` and `agent.claude.opus.b`) declare `headCovered: true` and keep their authored wizard hat or hood cleanly without cosmetic overlays (`biretta`, `featherCap`, `strawHat`, `pinnedHood`, etc.).
- **Tests and parity.** Adds regression assertions verifying Opus resolves strictly to `agent.claude.opus` and `agent.claude.opus.b` with `headCovered: true` and `null` head accessories, updates the 46-character roster counts across the sprite/portrait/LOD/material suites, and refreshes the 8 Opus digests in `identity-palette-parity.json`.

---

## v0.80.1 — *The Dyer's Lantern* · Dec 22, 2026

A pass over the look of the village. Robes, lamp posts and flowers keep their colour after dark, raised terraces catch the sun, the dusk sea turns violet, and snow lies where it used to miss. The World also starts and runs more smoothly, and a lead that is waiting on its subagents no longer shows as **YOUR MOVE**.

- **"Your move" waits for the crew.** A Claude lead whose turn has closed stays working while a subagent is still busy, including one that is quiet inside a long tool call (up to 30 minutes) or thinking (up to 5).
- **Colour after dark.** Villagers keep the hue of their costume at night on all three renderers. Lamp posts, braziers, planters, flowers and benches take lamplight as standing objects instead of bleaching to the colour of the paving.
- **Sunlight and shade.**
  - The Lighthouse, Command, Archive and north-east terraces no longer lie in their own shadow all day. What stands on them still casts shade, and so do higher decks on lower ones.
  - Wind in the trees no longer restarts the shade build, so shadows settle after a change of hour.
  - Leafy crowns cast solid shade, the quarry aqueduct casts an open arch, and the Mine's rock is lit by its own facets.
- **Sea.** The far sea mirrors the sky above the horizon, rose and violet at dusk instead of a grey band. Depth contours round the corners of the coast, the edge vignette no longer draws rings, and on WebGPU each part of the Harbor reflects from its own waterline.
- **Winter.** Lying snow now covers the highland terraces, western outcrops, cape rocks, sea arch and offshore stacks, and caps the Archive, wall and Tavern greenery. On the GPU renderers snow has a gentler tone, with blue-violet shade and cream light.
- **Villagers.**
  - Claude Sonnet villagers wear one of six distinct cloaks: violet, teal, wine, ink, silver or umber.
  - Tool glyphs are parchment instead of the working green, so NEEDS YOU bells stand out.
  - Villagers hold their request letters in the raised fist, and no longer stand inside planters.
- **Smoother World.**
  - The hidden 2D backdrop is not painted while the GPU frame covers it, and the switch from WebGL2 to WebGPU at startup reuses the baked terrain.
  - WebGPU extras such as light shafts switch off only under sustained GPU load, and return once it has passed.
- **Tests and baselines.** Adds coverage for night colour, snow cover, cloaks, letter grips, standing room, backdrop skipping and deck shade, and refreshes all six WebGPU golden baselines for the new look.

---

## v0.80.0 — *The Waiting Bench* · Dec 22, 2026

A lead that finishes its turn is no longer "idle": it takes a seat, shows **YOUR MOVE**, and waits for you. The top bar, sidebar, Dashboard and World now separate agents that need an answer from agents that are done and ready for your next prompt, and the Activity Panel shows what they finished with.

- **Your move.** A lead whose turn has closed gets its own count in the top bar, its own sidebar shelf, and its own Dashboard rank and filter. It never rings, notifies or blinks. It stays until you answer it or settle its Hobotnica or T3 Code thread, for at most 45 minutes, or 12 hours while that thread is still open. Finished subagents and headless runs are not listed.
- **Clearer attention in the World.**
  - NEEDS YOU plates show the name and reason from the first second, and no longer clip their last letter. They shrink only when space runs out.
  - Finished leads carry a quiet stone YOUR MOVE plate with their wait and keep their rest seat instead of walking to the gate. Close neighbours share one plate.
  - `A` selects one urgent agent or frames several, then steps through finished leads.
  - A crew's repo colour also shows as a ground ring.
- **Final message and resume.** The Activity Panel shows a lead's full closing message with a copy button, and the command that resumes the session. Threads started by Hobotnica or T3 Code have no resume command, and sessions known only through Hobotnica's live feed have neither.
- **Spend by job.** The Spend Map lists today's cost per job, with each crew added to its lead. A new session's first usage now counts toward today, and Claude costs that already include subagents say so and are not counted twice.
- **Calmer Dashboard and digest.** The away digest names finished leads and stays until dismissed. TOKENS and COST headers sort rows, approval cards show up to four lines, and the quota card no longer overflows.
- **Provider fixes.**
  - Grok turns close properly, and Grok and GLM helpers started by Hobotnica stay linked to their lead.
  - Codex turns that end in an error show as errors.
  - Antigravity usage covers the whole transcript.
  - A Claude subagent stopping no longer changes its lead's state.
- **Claude Opus 5.6 and Sonnet 5.6** have their own registry rows, pricing and 1M context window.
- **Leaner render loop.** On fast panels the World sleeps between frames, waking about 80 times a second instead of 240 on a 240 Hz display, at the same frame rate. Under reduced motion, still frames are skipped with villagers present. The unused ground radiance pilot is removed from both GPU backends.
- **Tests and baselines.** Adds coverage for retention, job spend, resume commands and the Grok adapter, speeds up the sprite manifest validator test, and refreshes four WebGPU golden baselines for the new plates.

---

## v0.79.2 — *The Solar Ring* · Dec 18, 2026

**Gemini Helium** (`agent.gemini.helium`) receives a focused solar-core emissive fix, a tilted orbital ring across all three reactive portraits, pixel-locked expression consistency, and a matching core glint in its UI insignia.

- **Clean solar-core emissive channels (`0.14 → 0.18`).**
  - Replaces the old global gold emissive keys (`#f8e8a3`, `#fdf782`, `#cd983b`, `#c48b34`) in `scripts/sprites/author-roster-channels.mjs`—which lit Helium's hair, nape, cuffs, and boots while leaving the `#d4a853` chest orb mostly dark—with three dedicated incandescent solar hues (`#fff9d6`, `#ffea6e`, `#f7bd38`, `48 → 51` colors, under the 64-color cap) applied strictly to the chest solar orb and twin shoulder gas vials across `sheet.png` and all 14 action groups in `actions.png` (`sheet.emissive.png`: `1749 → 1166` px; `actions.emissive.png`: `6187 → 3507` px; zero `y < 32` brow-jewel flicker on sheets).
  - Raises Helium's `emissive` strength in `author-roster-channels.mjs` and `claudeville/assets/sprites/manifest.yaml` from `0.14` to `0.18` (alpha `46`, matching `agent.codex.gpt56sol` and below the `0.20` daylight restraint ceiling), and bumps `style.assetVersion` to `2026-12-18-v080-helium-r2`.
- **Orbital-ring portraits & insignia glint.**
  - Adds a crisp tilted antique-gold orbital ring across the chest helium orb and incandescent specular glints on the orb core, twin shoulder gas vials, and brow circlet jewel in `portrait.png`, `portrait.alert.png`, and `portrait.celebrate.png` (`44` colors, binary alpha).
  - Locks all non-face pixels in `portrait.alert.png` and `portrait.celebrate.png` to `portrait.png` to eliminate scattered outfit/hair drift between expressions.
  - Adds a matching `#fff9d6` core highlight dot inside Helium's orbital-orb chest insignia in `claudeville/src/presentation/shared/AvatarCanvas.js`.

---

## v0.79.1 — *The Sunlit Brass* · Dec 18, 2026

Google's **Gemini Helium** (`gemini-helium`) joins the village as a full-featured solar-aether aeronaut (`agent.gemini.helium`) with all 14 action-strip animations, 3 reactive portraits, verified pricing, a 1M context window, and first-class `minimal` effort support—paired with a five-phase walnut-and-brass UI unification across desktop, mobile, and strip profiles.

- **Gemini Helium model, pricing, context & first-class `minimal` effort.**
  - Adds `gemini.helium` (`claudeville/src/config/models.json`, revision `2026-12-18`, regenerated `models.generated.js`) matching normalized aliases `gemini-helium`, `gemini-4-helium`, and `4-helium` (covering Antigravity slugs like `gemini-helium-minimal` / `gemini-helium-xhigh` and display labels like `Gemini Helium (Minimal)`), labelled `Gemini Helium` / `Helium` (`modelClass: "helium"`, `modelTier: "swift"`, `mood: "quick"`, `paletteKey: "gemini"`).
  - Priced at **$1.50 input / $7.50 output / $0.075 cache read** (95% discount) / **$0.50 cache write** per MTok with a **1,000,000-token** context window (verified Dec 18, 2026 against Artificial Analysis / Google DeepMind release specs; previously fell through to `default:gemini` at `$0.50/$3.00`, `agent.gemini.base`).
  - Promotes **`minimal`** to a first-class reasoning effort level across `antigravity.js`, `t3Lineage.js`, `ModelVisualIdentity.js` (`min`, distinct from `low` with no floor ring), `ActivityPanel.js` (`Minimal`), `AgentMood.js`, `AvatarCanvas.js` (plus a solar-orb `helium` insignia), and `NeonEffortPrism.js`, with a synthetic fixture (`scripts/adapters/fixtures/antigravity/helium-minimal.jsonl`) and unit test coverage.
- **Full Neon-parity `agent.gemini.helium` sprite suite (`46 → 47` roster).**
  - Ships a PixelLab Pro 8-direction base sheet (`sheet.png`, `736×920`, 48 colors, binary alpha, `walk` + `breathingIdle`), a complete 14-group, 55-row `actions.png` (`736×5060`: `read`, `wait`, `sit`, `strike`, `tinker`, `gaze`, `run`, `celebrate`, `doze`, `drink`, `errored`, `plan`, `talk`, `think`), 3 reactive `64×64` portraits (`portrait{,.alert,.celebrate}.png`), authored `glass-rune` material/emissive/occluder sidecars (`author-roster-channels.mjs`), behind-head effort regalia calibration (`ProviderEffortRegalia.js`), Chronicle archetype (`Helium Aeronaut`), `model-lineup` slot (`WorldScenarios.js`), and updated `anchors.json`, `roster-palettes.json`, `identity-palette-parity.json`, and `assetVersion` (`2026-12-18-v080-helium`).
- **Walnut chrome, popover coordination, dashboard density & profile parity.**
  - Unifies desktop walnut-and-brass chrome tokens (`--bg-0..3`, `--seam-brass` hairlines, 3×3 corner studs, lifted `--ink-3`/`--ink-4`, stale-chip contrast, and chrome-ramp/attn-face contrast guards in `theme-tokens.mjs`).
  - Coordinates Sound, Spend, and Connection popovers with unified `cv-frame--bg2` framing, mutual exclusion, hover-leave grace, keyboard/click pinning, tooltip/modal stacking, eager modal live regions, and modal-scoped toasts.
  - Improves Dashboard density and legibility: provider hue pips in the bell lane, compact bell lane at ≥4 cards with featured hero and detail restoration, crew/parent cross-refs replacing exposed kid strips, centered desktop top bar with non-lead `ERROR`/`LIMIT` mini-wells, calmer sidebar incident shelf and scroll gutter, and `Chronicle` Illuminator C5 sizing.
  - Tightens mobile (`/m/`) and strip (`/strip/`) profile parity: stacked mobile controls with 44px targets, centered portrait attention slot, aligned strip rail counts/oldest-bucket classes, duplicate toast suppression, crisp 8×8 SVG controls, and 4 new UI regression test suites (`chrome-polish-p4`, `dashboard-density`, `popover-coordination`, `profile-parity-p5`).

---

## v0.79.0 — *The Waking Company* · Dec 17, 2026

Every villager across the refreshed 46-character roster now moves with full 14-group `PixMiniMax` action strips (`55` rows, `736×5060`), complete 8-direction conversation, night-time bench dozing, Plan Mode scroll reading, and a held north-facing errored stance—joined by third-body swarm variety for flagship models, a rebuilt Guild Vanguard Codex default pair, a DeepSeek Flash `.b` reasoning ladder, and 8-direction animated village wildlife.

- **Streamlined & expanded 46-character roster (`44 → 46`).** Retires 9 legacy or rarely used sprite bodies (`agent.claude.base`, `agent.codex.base`, `agent.codex.gpt53spark`, `agent.codex.gpt54`, `agent.codex.gpt55{,.high,.xhigh}`, `agent.deepseek.reasoner`, and `agent.grok.composer`), routing retired models to their active families (`codex.default`, `deepseek.flash`, `grok.base`). Adds the new Guild Vanguard Codex default pair (`agent.codex.default{,.b}`), DeepSeek Flash `.b` variants across the `off`/`low`/`high`/`max` reasoning ladder (`agent.deepseek.flash{,.high,.xhigh}.b`), and 6 third-body `.c` variants for flagship swarm models (`agent.claude.opus.c`, `agent.claude.fable.c`, `agent.codex.gpt6astra.c`, `agent.codex.gpt56sol.c`, `agent.gemini.neon.c`, and `agent.deepseek.flash.c`)—each with 8-direction walk, idle, and action sheets, 3 reactive `64×64` portraits (`default`, `alert`, `celebrate`), authored material/emissive sidecars, and measured Codex weapon wrist anchors (`AstraWeaponPose.js`, `CodexCelestialGrips.js`).
- **Full `PixMiniMax` action-strip upgrade & sprite repairs.** Repairs walk, idle, and run prop/cape defects across 15 characters and fills every missing existing action-strip slot across the surviving roster before upgrading the remaining legacy `skeleton-v3` groups (`sit`, `drink`, `strike`, `tinker`, `gaze`, `celebrate`, `think`, and `wait`, with `wait` clearance/staff-grip rerolls and foot alignment) to `PixMiniMax` on unified palettes (`scripts/sprites/palette-lock-strip.mjs`).
- **Four new expressive villager behaviors (`42 → 55` rows, `10 → 14` groups).** Adds `talk` (`rows [42, 45]`, complete across all 8 directions at `360 ms` per step), `errored` (`rows [46, 48]`, north-only held AG-6 distress stance falling back to the plain north body), `doze` (`rows [49, 51]`, `se`/`sw`, chained from settled `sit` when idle at night with the procedural tankard suppressed, held on reduced motion or stale observations, mirrored in `IsometricRenderer.js` and `WorldFrameRenderer.js`), and `plan` (`rows [52, 54]`, `se`/`e`/`w`/`sw`, reading an open scroll/map in Plan Mode while suppressing the think chip and falling back to `think`).
- **8-direction fauna & animated tiny wildlife.** Upgrades village companions and livestock (`cat`, `dog`, `cow`, `sheep`, `goat`, `deer`) to 8-direction sheets with authored idle and sleep cycles, refreshes `prop.fauna.chicken` and `prop.heron`, and adds `prop.fauna.rooster`, `prop.fauna.otter`, and `prop.fauna.owl` (`WildlifeRenderer.js`, `scenery.js`). Expands `prop.duck` from 4 to 8 directions (`192×256`), adds 3-frame wingbeat sets for `prop.songbird` (`32×32`) and `prop.gullFlight` (`24×24`), and converts `prop.fishSchoolTeal` and `prop.fishSchoolKoi` into 4-frame `128×32` tail-swish strips.
- **Docs, tests & refreshed WebGPU baselines.** Syncs `claudeville/CLAUDE.md`, `docs/pixellab-reference.md`, `docs/motion-budget.md`, `scripts/sprites/generate.md`, `scripts/tests/README.md`, `models.json` / `models.generated.js`, `anchors.json`, `roster-palettes.json`, `identity-palette-parity.json`, and `WorldScenarios.js` for the 46-character roster and 14-group strips; keeps `art:gate` (`371` assets, `0` regressions, `0` feet-audit failures, `22` legacy allowlist entries) green; and refreshes all 6 tracked hardware WebGPU golden baselines under `claudeville/visual/golden/`.

---

## v0.78.0 — *The Hundred-Strong* · Dec 15, 2026

A hundred active villagers can now crowd the Portal and Mine at night without dragging the village down to a crawl. Across server ingestion, provider adapters, WebGPU residency, frame rendering, and crowd simulation, v0.78.0 eliminates the live 100-agent 1 FPS collapse while keeping the village visually unchanged (54/54 WebGPU/WebGL2 pixel parity cases passing, zero golden or art-budget regressions).

- **Calm live swarms from disk to browser.** Coalesces hook, push, and file-watch bursts to 10 Hz while flushing approval prompts immediately, caches `gitWireCodec` broadcast compaction, prefers compact sparse WebSocket v2 deltas, and batches browser `DomainEvent`, `AttentionService`, and `TabWriteLease` commits. Replaces full-tail rescans with compact incremental transcript aggregates in Claude (cutting warm scans on ~190 live sessions from seconds to ~10 ms with zero warm rereads), guarded append cursors in DeepSeek and MCP journals, persistent SQLite statements and watermarks in T3/Hobotnica and OpenCode, hash-indexed commit merging in `gitWorker`, and bounded derived caches in Kimi, Codex, Grok, and GLM.
- **Steady desktop WebGPU residency without eviction storms.** Scales desktop WebGPU total and cached-source budgets to 256 MiB (`768` texture keys, pressure grace and hysteresis) while keeping mobile, WebGL2, and constrained adapters strictly at 160 MiB. Eliminates night point-cast texture churn and `getImageData` readbacks via a 32-slot non-pageable canvas pool and `128 px` spatial reach grid, skips static light-tile re-binning, and upgrades `ground:semantics` to coalesced disjoint dirty rects.
- **No terrain freezes and tighter frame rendering.** Slices post-boot `CoastBake` restaging into `<= 4.7 ms` work units (down from `1,170 ms` stalls), adds a 2,048-entry label LRU and `PixelStampCache` with backing cleanup, excludes animated harbor wakes from albedo paging, caches masked selected-agent X-Ray silhouettes and tight Forge depth carves, pools scene records and WebGPU bind groups, and adds dual-backend lazy 3-neighbor `rimAlpha` caching while preserving the 72-byte V9 GPU record ABI.
- **Indexed crowds, calmer side panels, and live-parity gates.** Indexes visitor allocations, pose pressure, road bins, visitor tile candidates, crowd neighbor bins, and stationary occlusion while preserving ORCA avoidance invariants; staggers `IsometricRenderer` periodic work and stops queued visitors from re-auctioning every 250 ms; defers collapsed sidebar indexing, unknown-model persistence, and hidden-mode call tape updates; and adds deterministic `w2-live-{50,100,150}-agents` scenarios, `--mode=live-parity` benchmarking, an opt-in `dense-100-night-frontier` capture preset, and 11 performance regression test suites.

---

## v0.77.1.2 · Dec 12, 2026 — Hotfix

- Moved the bridge-side duck and civic lily pads onto open river water and kept every duck clear of bridges, buildings and trees.
- Moved the Forge dog onto the clear paved forecourt off the quenching trough, switched the Archive cat to a side-profile promenade prowl, gave the farm animals wider grazing loops with a second hen, and added idle animal motions, dovecote doves and warm-season beehive bees.

## v0.77.1.1 · Dec 12, 2026 — Hotfix

- Moved the farm uphill and shifted the grazing routes so the fences, trough and animals stay clear of the windmill stairs.

## v0.77.1 — *Three Waters* · Dec 12, 2026

Follow the spring from the Archive down to the Harbor. On clear winter nights, look north for a veil of green and violet light above the mountains.

- **A sky beyond the village.** The aurora folds across the full view. Stars gather along the Milky Way, clouds drift between two ranges of peaks, and distant shore lights glimmer on the water. Clear nights bring out stone and slate even when the moon is down. Reduced motion holds the sky still.
- **An island in relief.** Stairs climb to the Archive, windmill and lighthouse. A stone bridge crosses the canal, the old aqueduct breaks off above the western cliffs, and tidal arches support the lower quays.
- **Work you can recognize.** Zoom in to see all nine workplaces. Readers turn pages, smiths check their work, and a new delegate receives a sealed letter. A confirmed push sends the ship out under sail.
- **Weather that reaches the ground.** A gust passes through trees, hanging signs and smoke. Footsteps disturb puddles and snow collects along stair edges. Gulls skim the water, and songbirds take shelter before storms.
- **More room for your agents.** The desktop village gains 24 pixels of width and four of height. The camera gives the oldest unanswered request priority. Quieter labels leave faces and bells visible in a crowd.

## v0.77.0 — *The Lamplighters* · Dec 11, 2026

Watch an agent open a book on the Archive steps. When they need an answer, a brass bell stands out against the firelight at Command. Press **A** to find them, even with a filtered Dashboard. When work resumes, the bell disappears.

- **Room on the steps.** Visitors consider how much of a neighbor's face and hands they would cover. The Archive line breaks into pairs, Command keeps its ranked queue clear of the briefing spots, and messengers look for a free shoulder beside the recipient. On busy days, extra visitors gather along the Archive bank and the east side of Command.
- **A glimpse indoors.** Opening the Archive reveals bookshelves, a candle and a ribboned folio. Beyond Command's gate, a stone stair turns under a red hanging. The original shutters, hinges and glowing sills frame both scenes.
- **Work by lamplight.** Readers turn a single page. Taps, lookups and strikes have distinct timing, with a short warm accent at the Forge on contact. Quieter paving and more localized pools of light leave space around the cast. Uneven swells break the copper reflection near the Harbor.
- **Find the right villager.** Bells, errors and quota marks have a dark backing from the first moment. Garment trim carries through to portraits. Dashboard focus follows reordering and keeps the selected exception visible through filters. Dense rows keep their numbers at 1280px. Long approvals scroll under the tabs on mobile.
- **A trustworthy roster.** Late or invalid Hobotnica messages cannot undo a newer removal. A verified new turn can reopen a completed session. REST readers refresh old snapshots on demand and see roster changes independently of usage polling. Gemini distinguishes zero, partial and unavailable usage.
- **A calmer Dashboard.** Repository scans keep Harbor and Chronicle up to date without adding a Repo Watch agent. The top bar gives local scans, polling and delayed heartbeats 30 seconds before showing STALE. A disconnected socket still starts reconnecting immediately.
- **A quieter renderer.** Frozen WebGPU scenes can reuse their last frame with Frontier enabled. A returning village can load saved terrain without waiting for artwork from another season. Reduced motion checks reachable destinations directly. The display clock keeps its phase across uneven refresh rates. Lighting maps use the correct atlas rectangle, and the layered renderer retains only the action rows it needs.
- **Six scenes under watch.** Hardware captures now distinguish Frontier from the standard controls and check for hidden critical faces and overlapping labels. A separate interaction check follows a reader through a wait, selection and resumption with motion on and off.

---

## v0.76.1 — *The Third Star-Knight* · Dec 11, 2026

OpenAI released GPT-6.3 Astra (`gpt-6.3-astra`), and its ID did not match any registry row—so active Astra 6.3 agents walked into the village as the generic Codex battle-engineer (`agent.codex.gpt54`), labelled `Codex` and priced at the default OpenAI rate. GPT-6.3 Astra now arrives under its own name and in Astra armor.

- **GPT-6.3 Astra identity and sprites.**
  - Adds `codex.gpt-6-3-astra` matching the normalized alias `gpt-6-3-astra` (covering bare `gpt-6.3-astra`, `GPT-6.3-Astra`, `gpt_6_3_astra`, `openai/gpt-6.3-astra`, and OMP's `openai-codex/gpt-6.3-astra`).
  - Reuses the `gpt6astra` class, `mythic` tier, both silver-and-violet star-knight body variants (`agent.codex.gpt6astra` and `agent.codex.gpt6astra.b`), halberd (`worldsplitter`), and Astra effort ladder, labelled `6.3 Astra`. No sprite PNGs changed.
- **Verified pricing, context window, and fallback.**
  - Priced at $8 input, $40 output, $0.40 cache read, and $10 cache write per MTok (30-minute retention; static estimates omit >272K long-context multipliers) with a 1,050,000-token API context window (live Codex CLI rollouts still override with their observed `model_context_window`).
  - Verified against [OpenAI's GPT-6.3 Astra model page](https://developers.openai.com/api/docs/models/gpt-6.3-astra) on Dec 11, 2026 (registry revision `2026-12-11`).
  - Before this row, `gpt-6.3-astra` fell through to `default:codex` / `default:openai` ($1.25 / $10, 258,400-token fallback context, `agent.codex.gpt54`). Bare `gpt-6` and `astra` remain unmatched.
- **Fixture & parity coverage.**
  - Adds a minimal Codex rollout fixture (`scripts/adapters/fixtures/codex/astra-6-3.jsonl`), extends model-registry and turn-state tests, and records the `codex.gpt-6-3-astra` digest in `identity-palette-parity.json`.

---

## v0.76.0 — *The Guild's Mastery* · Dec 11, 2026

A whole-cast and whole-world refinement milestone with zero new features—completing 44/44 unified villager palettes, 44/44 reactive portrait trios, 44/44 genuine 8-direction 6-frame run gaits, 9/9 brass-rimmed Building Sheet guild medallions, 14 remastered wearable accessories, forged Codex weapons, rippling heraldic pennants, 81/96 WebGPU photometric `surface-v1` relief pages (including all 18 winter trees), 15 sculpted seasonal prop overlays, dressed ashlar grain across walls and quays, and cutting the `art-budget.json` legacy allowlist from `144` down to `23` (`-121` entries).

- **Full 44/44 Roster Mastery — unified palettes, reactive portraits, real 8-dir run gaits, and forged arms.**
  - Remasters all remaining **40 villager bodies** onto unified `40–54`-color palettes with `#060402` warm-ink contours, `0%` semi-alpha, preserved `paletteSource` crowd-recolor bands and emissive channels (eliminating all 40 character allowlist entries in `scripts/sprites/art-budget.json`), restoring glowing crests on `agent.codex.gpt56luna.b` and `agent.codex.gpt56sol.b`, alternating rear-walk strides on `agent.claude.fable` and `agent.claude.opus`, warm vermilion robes on `agent.zai.{glm,glm.b,flash}`, and directional fixes on `claude.haiku`, `gemini.neon`, and `deepseek.reasoner`.
  - Completes **44/44 reactive character portrait trios** (`portrait{,.alert,.celebrate}.png`, `+68` new portraits) and **44/44 genuine 8-direction, 6-frame `run` gaits** (`+15` new PixelLab `running-6-frames` cycles with measured `Codex*Grips.js` wrist anchors).
  - Remasters all **14 wearable accessories** (`overlay.accessory.*`, `0%` Tier-A), forges `equipment.codex.dawnblade` (`40.9% → 0.9%` Tier-A) and `equipment.codex.greatsword` (`27.9% → 0.7%` Tier-A) with steel bevels and fullers, upgrades the shared `overlays/pennant.strip.png` with downwind cloth folds on its exact 5 `PixelPennant` runtime tone keys, and completes **Z.ai (GLM) & Kimi (Moonshot)** effort-halo and craft-ritual parity (`ProviderEffortRegalia.js`, `WorkDownbeats.js`, `ModelVisualIdentity.js`) with hosted OpenCode/OMP `paletteKey` lookup and horizontal run head-apex tracking in `AgentSprite.js`.
- **Guild Medallions, Masonry Harmony, Offshore Landmarks, and Dressed Stone Grain.**
  - Replaces all **9 Building Sheet portraits** (`building.*/portrait.png`) with bespoke `64×64` brass-rimmed guild medallions, synchronizes building sub-parts (`archive/door`, `command/{gate,braziers}`, `harbor/bunting`, `tavern/banked`, `watchtower/lens`), and tames `building.portal/*` (`Tier-A 11.0% → 0.2%`, `0` building flags).
  - Remasters 11 baker-locked civic props (`prop.villageGate`, `prop.villageGateDoors`, `prop.villageWallSeaTower`, `prop.plazaFountain{,Water}`, `prop.plazaBrazier{,.lit}`, `prop.wallBrazier{,.lit}`, `prop.lantern`, `prop.tavernTable.{se,sw}.{front,back}`), harmonizing Gate and Sea Tower mortar joints with the curtain wall (`bake-village-gate.mjs`), remasters the Runic Tide-Island (`quota-terrace-island.png`), `prop.quotaPillar`, `prop.lagoonSpillway`, terrace stair/corner kit, `prop.wallIvyCurtain`, 4 offshore sea-channel landmarks (`prop.seaStack.{a,b,c}`, `prop.reefWreck`, grain `0.29–0.49 → 0.97`), coastal fauna & atmosphere (`gullFlight*`, `gullPerch`, `heron`, `fishSchoolTeal`, `rain.splash`, `moon.crescent`), and 3 9-slice UI attention frames (`ui/attn{,-error,-limit}.png`).
  - Authors the toroidal `128×128` `terrain.grain.ashlar/sheet.png` macro plate wired across terrace retaining walls (`GroundBake.js`), curtain walls including lit stop 6 (`VillageWall.js`, `TerraceWallPattern.js`), and dressed harbor quay stones (`CoastBake.js`), removes the disconnected floating 2×2 mid-channel millpond between Harbor and Forge (`SurfaceProjection.js`), and aligns Mine ore-cart cargo nuggets cleanly onto the top ore bed (`LandmarkActivity.js`, `MinePortalPainters.js`).
- **81/96 WebGPU Photometric `surface-v1` Relief Pages & 15 Sculpted Seasonal Props.**
  - Expands photometric `surface-v1` relief from `33 → 81 / 96` WebGPU pages (`5.50 MiB` RGBA8 VRAM, `81/81` deterministic `bake-depth-channels.mjs --check`): `+30` standing landmarks/monuments/trees/boulders and `+18` winter trees (`14` `.bare` + `4` `.snow` wired directly in `GpuSceneBuilder.js`), plus exact `.occluder.png` depth-height preservation for `surfaceCode: true` standing props (fixing Runic Tide-Terrace pillar depth occlusion), repo-stone & terrain-baked surface attachment (`ChronicleMonuments.js`, `TerrainSceneBuild.js`), and decoupling `prop.windmillSails` from tower masonry relief (`IsleLandmarks.js`).
  - Ships **27 sculpted NB3 seasonal overlays** across **15 village props** (`12` hero landmarks with Winter + Autumn overlays, plus `3` Winter roof overlays on `prop.farm.dovecote`, `prop.firewoodStack`, and `prop.toolRack`), autumn `prop.wallIvyCurtain` harmony, and late-decode terrain-bake invalidation (`PropWinter.js`, `IsometricRenderer.js`).

Collected from commits `e10b2232` through `872858c3`.

---

## v0.75.0 — *The Masterwork Isle* · Dec 11, 2026

A whole-island visual craft milestone built with zero new UI bloat or runtime dependencies—elevating the ground, shore, every landmark building, every bridge, the entire 13-class Harbor fleet, 60 village props, and the full island forest with Nano Banana 3 master remasters, sculpted Winter and Autumn architectural overlays, zero-VRAM WebGPU ground micro-relief, and paged full-world HD-2D photometric `surface-v1` lighting.

- **The Living Ground & Shore — toroidal macro-grain terrain plates, ground cover, and analytic micro-relief.**
  - Authors six true toroidal `128×128` NB3 ground-grain plates (`terrain.grain.{meadow,dirt,sand,marsh,cobble,plaza}/sheet.png`) calibrated on C1 terrain ramps with wrap-continuity and anti-periodicity checks (`scripts/sprites/art-analyze.mjs`, `scripts/tests/terrain-macro-grain.test.mjs`), wired into `GroundBake.js` alongside `SURFACE_VARIANT_SCALE` variant switching and `CoastBake.js` bank stonework polish.
  - Re-authors 18 ground-cover botanical and mineral `veg.*` sprites plus 3 shoreline/wall props (`prop.cairn`, `prop.driftwood.log`, `prop.wallIvyCurtain`) while preserving baker-locked silhouettes.
  - Adds a zero-VRAM 4-tap analytic 2:1 ground micro-relief pass for `terrain:static` in `gpu/wgsl/scene.js` (strictly skipped on water, dark ink crevices, `surface-v1` pages, and `reliefStrength === 0`).
- **The Architectural Masterwork — 9 buildings, 4 bridges, fresh photometric relief, and sculpted Winter & Autumn overlays.**
  - Remasters all nine hero buildings (`command`, `watchtower`, `harbor`, `tavern`, `portal`, `forge`, `mine`, `taskboard`, `archive`) and all four bridges (`bridge.landmark.{civic.ns,rustic.ns,farm.ew}`, `bridge.ew`) under strict silhouette locks (`IoU 1.000`, `26/26` bakers passing), with hardened Harbor 3-pier underside and facade-material stone-drift guards (`bake-surface-channel.mjs`, `bake-harbor-underside.mjs`, `paint-facade-materials.mjs`).
  - Re-bakes 4-direction photometric `.relief.png` and `base.surface.png` maps across all nine buildings and three landmark bridges (`PHOTOMETRIC_STANDING_TARGETS`), keeping `world-pilot` compact at `2048×1056`.
  - Ships 24 sculpted **Winter** (`winter.png`, snow drifts & icicles on `ART_RAMPS.snow`) and **Autumn** (`autumn.png`, crimson/russet ivy & fallen leaves) overlays across all nine buildings and three landmark bridges—lazy-loaded off the boot path via `AssetManager.requestSeasonalAssets(season)`, cutaway-masked in `BuildingSprite.js`, and wired with `surface-v1` parity across Canvas 2D, WebGL2, WebGPU, `PropWinter.js`, and `BridgeParapet.js`.
- **Harbor Fleet, Village Dressing & Full-World Paged HD-2D Relief.**
  - Remasters all **13 Harbor ship classes** (`skiff`, `cutter`, `sloop`, `brigantine`, `galleon`, `dreadnought`, `flagship`, `stack5..50`) across SW and NW authored views with 10-frame CleanEdge roll strips, `#91b2a8` waterline keel lips, verified masthead coordinates, and pixel-locked `.emissive.png` lantern sidecars.
  - Remasters **60 village props** across civic, market, arcane, farm, dockyard, workshop, and festival groups (ratcheting `art:gate` advisory flags down from `94` to `68`), and re-authors `prop.windmill.emissive.png` (`91 px`, zero stone bleed) in `scripts/sprites/emissive-sidecars.mjs`.
  - Bakes 17 new 4-direction photometric `.relief.png` and `.surface.png` maps for **14 standing canopy tree species** (`oak`, `maple`, `birch`, `willow`, `pine`, `poplar` large/tall + `.b`) and **3 baker-locked civic landmarks** (`prop.plazaFountain`, `prop.villageGate`, `prop.villageWallSeaTower`), raises `MAX_SURFACE_PAGES` to `96` in `GpuWorldRendererWebGPU.js`, attaches leafy tree relief consistently across steady and wind-sway frames in `GpuSceneBuilder.js` (eliminating gust flicker), and keeps whole-source trees paged on `albedoPage` by subtracting `v_texelRect.xy` in `gpu/wgsl/scene.js` `sampleSurfaceV1` (`scripts/tests/full-world-surface-relief.test.mjs`).

Collected from commits `ba186579` through `b2fb4b3e`.

---

## v0.74.0 — *The Living Relief* · Dec 10, 2026

An HD-2D lighting, horizon atmosphere, craft ritual, and local Chronicle storytelling milestone—baking photometric stereo Nano Banana 3 normal and ambient-occlusion maps into WebGPU `surface-v1` pages for all nine village buildings and four standing hero landmarks, painting seamless parallax mountain ridges, sunlit cloud decks, tapered auroras, and far-sea wildlife across the northern horizon, adding five bespoke provider-signature craft ritual FX strips with emissive GPU parity, and introducing *The Illuminated Chronicle* opt-in local BYOK studio.

- **HD-2D photometric normal/AO `surface-v1` lighting across 9/9 buildings and 4 hero landmarks.**
  - Introduces the deterministic photometric stereo solver (`scripts/sprites/bake-photometric-surface.mjs`, `scripts/tests/photometric-surface.test.mjs`) and high-pass per-face fusion in `scripts/sprites/bake-depth-channels.mjs` and `scripts/sprites/bake-forge-openfront.mjs`, preserving upper-hemisphere wall/roof normals and strict `protectInk` keyline protection.
  - Bakes 13 tracked `.relief.png` masters under `scripts/sprites/sources/photometric/` into `base.surface.png` / `.surface.png` pages for all nine landmarks (`archive`, `command`, `forge`, `harbor`, `mine`, `portal`, `taskboard`, `tavern`, `watchtower`) plus four standing hero landmarks (`veg.tree.ash.world`, `prop.beaconRock`, `prop.reefWreck`, `prop.seaStack.a`).
  - Raises `MAX_SURFACE_PAGES` to `32` in `GpuWorldRendererWebGPU.js`, packs `surfaceReliefStrength` into the existing frame-uniform pad at offset `600` (`FRAME_UNIFORM_BYTES === 960`), couples sun and local-light dot-products with `protectInk` in `gpu/wgsl/scene.js`, attaches standing surfaces in `GpuSceneBuilder.js` (skipping unsheared leaning tree frames), and wires the `Surface Relief` (`Off | Subtle | Rich`) setting across `DisplaySettings.js`, `SettingsPanel.js`, `TopBar.js`, `IsometricRenderer.js`, `WorldBackendController.js`, and `scripts/tests/hd2d-surface-relief.test.mjs`.
- **Painted parallax horizons, tapered auroras, moons, headlands, and far-sea wildlife.**
  - Adds `--mode=horizon-band` to `scripts/sprites/finish-nb3.mjs` with wrap continuity metrics and authors seamless 3-course ridge and layered cloud-deck strips (`atmosphere.horizon.{ridge,clouds}.*.png`), re-authored tapered boreal aurora curtains (`atmosphere.aurora.{a,b,c}.png`), sculpted moons (`atmosphere.moon.*.cool.png`), distant headlands (`prop.farShore.{a,b}.png`), and animated far-sea wildlife (`fauna.horizon.{whale,dolphins,gulls}.png`).
  - Wires memoized parallax ridge/cloud rendering and pooled far-sea wildlife draw descriptors with reduced-motion freezing into `SkyRenderer.js`, `HorizonLife.js`, and `scripts/tests/sky-parallax.test.mjs`.
- **Five provider-signature NB3 craft ritual FX strips with emissive GPU parity.**
  - Authors five 4-frame `128×32` ritual strips with `#060402` keylines and matching `.emissive.png` sidecars (`overlay.ritual.{claude,codex,deepseek,gemini,grok}`), wired into `WorkDownbeats.js`, `AgentSprite.js`, and `AgentGpuOverlayRenderer.js` with GPU-shed beat ownership, reduced-motion/LOD gating, and regression coverage in `scripts/tests/ritual-fx.test.mjs`.
- **The Illuminated Chronicle — opt-in local BYOK storybook plate studio.**
  - Adds `ChronicleStoryCompiler.js`, `services/illuminatorService.js`, `server/illuminatorRoutes.js`, and six loopback-guarded `/api/illuminator/*` routes documented in `docs/local-api.md` (offline by default; explicit opt-in via `CLAUDEVILLE_GEMINI_API_KEY` or `0600` local key file only; max-1 concurrency, `redirect: 'error'`, byte-capped magic-byte image validation, and key redaction).
  - Supports **Personalized Day** mode (default — calendar date, top 3 real project names with worktree filtering, frequency-ranked lead villagers, sanitized commit/release themes, earned Day Seals, optional day-focus note, project heraldry, Manuscript/Woodcut border cartouches, and expandable prompt inspection while scrubbing secrets/paths/URLs) alongside **Strict Zero-PII** symbolic-only mode.
  - Integrates the Illuminator drawer, stacked two-row Chronicle header controls, Tapestry Band 2 plate embedding, Postcard Studio **Illuminated Plate** framing, and Settings BYOK controls across `ChroniclePanel.js`, `ChronicleTapestry.js`, `PostcardStudio.js`, `SettingsPanel.js`, `modal.css`, `scripts/tests/chronicle-story-compiler.test.mjs`, and `scripts/tests/illuminator-routes.test.mjs`.

Collected from commits `d18c4295` through `34637495`.

---

## v0.73.0 — *The Verdant Illuminator* · Dec 10, 2026

A village-wide Nano Banana 3 Round 2 visual milestone—re-authoring the forest canopy, five lifted-roof cutaway interiors, offshore landmarks, repository monuments, festival props, and village fauna, completing 9/9 living building animations, adding four alternate swarm bodies, four provider-native behind-head effort regalia families, 6-frame run gaits and reactive portrait busts for the active roster, and an illuminated suite of Harbor medallions, guild crests, milestone seals, framed Postcard mats, and repeated-edge walnut UI chrome.

- **Trees, foliage variants, and deterministic NB3 pipeline modes.**
  - Extends `scripts/sprites/finish-nb3.mjs` (and `scripts/tests/finish-nb3.test.mjs`) with deterministic modes for cutaway interiors, species-locked vegetation with bare-trunk pairing, fauna sprite sheets, UI medallions, and 9-slice chrome tiles.
  - Re-authors 28 legacy tree PNGs (`oak`, `maple`, `birch`, `willow`, `pine`, `poplar` plus `.bare`/`.snow` twins), patches `veg.tree.ash.world{,.snow}.png`, and introduces 6 silhouette variants (`veg.tree.oak.large.b`, `veg.tree.pine.tall.b`, `veg.tree.poplar.tall.b` plus winter twins) wired through `FoliageRenderer.js`, `GroundBake.js`, `SceneryEngine.js`, and `scripts/tests/turning-year.test.mjs`.
- **Five illustrated cutaway interiors and 9/9 living building parts.**
  - Re-authors all five lifted-roof cutaway interiors (`Command`, `Archive`, `Harbor`, `Watchtower`, `Mine`) from ten tracked Nano Banana 3 sources under `scripts/sprites/sources/` on single `-0.5` rear wall planes with zero foreground or live-fixture collisions, backed by deterministic `bake-cutaway-*.mjs` checks (`26/26` bakers passing).
  - Completes 9/9 living building parity with Tavern `hearth.png` (gated off while banked), Watchtower `door.png`, Archive `astrolabe.png`, and `lamps`-gated Chronicle night accents (`building.portal/obeliskBraziersGlow.png`, `building.mine/crystalPlinthGlow.png`), palette-locks `building.watchtower` (`120 → 94` colors, removing its `art-budget.json` override), rebakes `world-pilot` (`2048×1056`), and adds `scripts/tests/building-part-gates.test.mjs`.
- **Repository monuments, coastal landmarks, festival props, and village fauna.**
  - Re-authors 22 world props (`prop.repoStone.{cairn,stone,pillar,obelisk}`, `prop.reefWreck`, `prop.beaconRock`, `prop.seaStack.{a,b,c}`, `prop.oreCart`, `prop.lakeShrine`, `prop.runeBrazier` + emissive sidecar, `prop.mangroveRoot.{arch,twisted}`, `prop.crabPots`, `prop.noticePillar`, `prop.toolRack`, and `prop.festival.*`) alongside a stepped bonfire flame cycle in `VillageCalendar.js`.
  - Re-authors and foot-locks 12 livestock and village fauna assets (`sheep`, `goat`, `cow`, `deer`, `chicken`, `dog`, `cat`, `duck`, `songbird{,.up,.down}`, `fishSchoolKoi`), aligned with `WildlifeRenderer.js` waterline and pose crops and ratcheting `scripts/sprites/art-budget.json` down (`188 → 144` legacy entries, `0` violations).
- **Scoped roster run gaits, 4 alternate `.b` bodies, reactive portraits, and 4 provider-native effort regalia.**
  - Authors 6-frame, 8-direction `run` gaits for `agent.deepseek.pro`, `agent.gemini.carbon`, `agent.gemini.carbon.b`, `agent.gemini.argon`, `agent.gemini.hydrogen`, and `agent.grok.base`, and completes `agent.grok.base`'s missing `read`, `gaze`, `celebrate`, `drink`, and `think` strips (enforcing transparent undeclared direction cells in `manifest-validator.mjs`).
  - Adds four full alternate `.b` swarm bodies (`agent.deepseek.pro.b`, `agent.gemini.argon.b`, `agent.grok.base.b`, `agent.gemini.hydrogen.b` — raising the roster to 44 characters) plus crisp 1 px-native `64×64` reactive portrait trios (`portrait{,.alert,.celebrate}.png`) across the active roster, wired in `AvatarCanvas.js` (`waiting_on_user`/`errored` → `alert`; `completed`/proud mood/`celebrate` → `celebrate`) and validated in `manifest-validator.mjs`.
  - Ships 12 NB3-authored behind-head pixel-art effort halos + `.emissive.png` sidecars across four families (`deepseek`, `gemini` non-Neon, `grok`, `codex` × `xhigh`/`max`/`ultra`), riding Layer 1 with Canvas 2D/WebGL2/WebGPU parity, per-pose `headApex` seating offsets, and raw `max`/`ultra` tiers on non-celestial Codex models (`ProviderEffortRegalia.js`, `provider-effort-regalia.test.mjs`).
- **The Illuminator's Press — UI medallions, guild crests, frames, tapestry busts, and chrome.**
  - Adds 36 bespoke pixel-art UI assets under `claudeville/assets/ui/` (9 Harbor ship-class medallions, 10 provider guild crests, 5 Chronicle milestone seals, 4 carved frame ornaments/wax seal, Evensong emblem, Quiet Village Gate vignette, and repeated-edge `15×15` walnut/ornate 9-slice frames in `frame-kit.css`), wired through `UiAssets.js`, `HarborFleetCard.js`, `ChroniclePanel.js`, `ChronicleTapestry.js` (deterministic historical `64×64` cast busts, zero-PII), `Postcard.js` (4 mat presets with mat-ring clipping and preloaded living frames, `textCalls === 0`), `PostcardStudio.js`, `DashboardRenderer.js`, `QuotaLedgerCard.js`, `TopBar.js`, and `scripts/tests/v073-illuminators-press.test.mjs`.

Collected from commits `8bc5b39e` through `9815128f`.

---

## v0.72.1 — *The Calm Reach* · Dec 09, 2026

Eliminates the blocky pale-blue diamond seam around the WebGPU Frontier Harbor basin so Harbor water blends seamlessly into the surrounding ocean across every lighting mood while preserving crisp live planar reflections and wave ripples.

- **Unified Harbor-to-sea water sky and glint continuity.**
  - Removes the `!planarOwns(v_world)` carve-out in `gpu/wgsl/scene.js` so the Harbor clean bed receives the exact same `applyWaterSky` and `seaSkyHue` shading, wave swells, and sun/moon glints as the open sea.
  - Passes `skyFar[3] = 0` from `GpuWorldRendererWebGPU._encodeFrontierWater` and short-circuits empty planar rays (`skyWeight == 0u && objAlpha == 0u`) in `PlanarWaterPass.js` to return `refracted.rgb` directly—preserving horizontal wave-ripple refraction, foam crests, and glints bit-exact while keeping live building, pier, piling, and boat reflections at full Fresnel strength.
- **Smooth organic Harbor reflection basin envelope.**
  - Smooths the coarse `64×32` iso-tile Harbor footprint in `GpuWorldRendererWebGPU.waterInputs()` with a two-pass separable box blur on the 2 px coast grid (`blurR = 14`, threshold `0.24`), rounding jagged tile stair-steps and preserving the full Harbor clocktower reflection tip inside the `1024×512` mirror budget.
  - Adds regression coverage in `scripts/tests/w5-a-wire.gpu-frontier.test.mjs` for unified clean-bed sky continuity, empty-ray pass-through, and smoothed basin rounding.

Collected from commit `c360d788`.

---

## v0.72.0 — *The Gilder's Atelier* · Dec 09, 2026

A village-wide pixel-art and animation milestone built on a deterministic sprite post-processing pipeline—shipping bespoke 64×64 RPG bust portraits for all 40 characters, nine Building Sheet landmark emblems, pixel-registered Chronicle dressings across all nine buildings, lifted-roof cutaways for the Watchtower and Token Mine, zero feet-audit debt, 40/40 Tavern `sit` and Archive `read` coverage, and 8-direction `run` gaits for all seven Claude models.

- **64×64 RPG bust portraits across all 40 characters and portrait pipeline.**
  - Introduces the deterministic Nano Banana 3 post-processor and canvas-prep baker (`scripts/sprites/finish-nb3.mjs` and `scripts/tests/finish-nb3.test.mjs`) enforcing integer grid snapping, binary alpha, selective `#060402` inking, and strict sheet-palette locking (`0` new colors).
  - Authors dedicated `64×64` RPG bust portraits for all 40 character bodies (`claudeville/assets/sprites/characters/*/portrait.png`), replacing zoomed sprite crops across the Agent Roster, Call Card (`68×68` framing), Dashboard, and Hall of Lives (`64×64`).
  - Wires bust `PaletteSwap` robe/trim/accent recoloring and clean 64 px framing through `AvatarCanvas.js`, `services/portraitRenderer.js` (`/api/portrait`), `ChroniclePanel.js`, and `manifest-validator.mjs`.
- **Landmark emblems and complete 9/9 Chronicle building dressings.**
  - Authors nine `64×64` medieval landmark emblems (`buildings/building.*/emblem.png`) wired into the Building Sheet header (`BuildingPanelRenderer.js`) and enforced by `manifest-validator.mjs`.
  - Completes pixel-registered, two-frame Chronicle dressing layers for the remaining six landmarks (Watchtower, Token Mine, Task Board, Command Center, Portal Gate, and Git Harbor — 9/9 landmarks), updating `MonumentRules.js`, `BuildingVisualRegistry.js`, `villageCalendar.js`, and the rebaked `world-pilot` atlas (`2028×1007`).
- **Lifted-roof Bayer cutaways for Watchtower and Token Mine.**
  - Authors lifted-roof interior cutaways and deterministic bakers for the Watchtower (*Keeper's Signal Room*, `scripts/sprites/bake-cutaway-watchtower.mjs`) and Token Mine (*Crystal Assay Drift*, `scripts/sprites/bake-cutaway-mine.mjs`), wired into `BuildingCutaways.js`, `BuildingSprite.js`, `check-bakers.mjs`, and `validate-buildings.mjs` with OpenFront cutaway tests.
- **Full roster animation parity, zero feet-audit debt, and 8-direction Claude run gaits.**
  - Repairs all 15 ratcheted `legacyFeetAuditGroups` entries (`15 → 0`) and fills all four missing directional facings (`agent.claude.opus` east `celebrate`, `agent.claude.sonnet` south-east `celebrate` and east `gaze`, and `agent.codex.gpt56sol.b` north `read`).
  - Completes `agent.deepseek.pro` (`sit`, `gaze`, `celebrate`, `think`, `drink` — achieving 40/40 Tavern `sit` coverage) and adds Archive `read` for `agent.codex.gpt55.high` and `agent.grok.base` (achieving 40/40 Archive `read` coverage).
  - Authors 8-direction, 6-frame `run` gaits (`336` cells) for all seven Claude models (`fable`, `fable.b`, `mythos`, `opus`, `opus.b`, `sonnet`, `haiku`), centers `agent.claude.mythos` run hoods on the effort-crest apex window, updates all semantic sidecars and `anchors.json`, and registers all seven baked-prop Claude models in `scripts/tests/run-gait.test.mjs`.
- **Legacy palette harmonization, Fable bust app icons, and refreshed showcase.**
  - Harmonizes 20 legacy high-color weapons, effort overlays, and village props onto crisp palettes (tightening 44 allowlisted entries in `scripts/sprites/art-budget.json` at 0 `art:gate` violations across 286 assets).
  - Bakes crisp `64×64` Fable bust app icons and favicons (`scripts/sprites/bake-app-icons.mjs`) and refreshes all six GPU marketing screenshots under `docs/assets/github/`.

Collected from commits `e87a933f` through `d6267cda`.

---

## v0.71.0 — *The Mason's Plumb* · Dec 04, 2026

A six-phase code-health, hardening, and architecture pass across the server, adapters, WebGPU/Canvas world renderer, audio engine, and test suite—decomposing nine monoliths in half (51,627 → 25,113 LOC), tightening runtime/GPU/wire reliability, introducing zero-tolerance architecture and export ratchets, and speeding up the unit test suite by 59% with bit-exact zero-pixel WebGPU parity.

- **Monolith decomposition, lazy loading, and ordered teardown.**
  - Splits `claudeville/server.js` (3,880 → 556 LOC) into seven acyclic modules under `claudeville/server/` (`httpStatic`, `broadcastState`, `perfRoutes`, `portraitRoutes`, `hobotnicaBridge`, `wsTransport`, `watchManager`) with `/server/*` 404-blocked and all runtime test seams preserved.
  - Refactors `t3code.js` (1,538 → 56 LOC) and `gitEvents.js` (4,703 → 65 LOC) into clean façades over acyclic `claudeville/adapters/lib/` modules (`t3StateDb`, `t3Lineage`, `t3GlmProjection`, `gitWorkerState`, `gitShellParser`, `gitWireCodec`, `gitRepoIdentity`, `gitWorker`).
  - Extracts lazy-loaded `character-mode/ChronicleMiniatures.js` from `App.js` (keeping sky sampling synchronous and Archive/Evensong loading on demand), splits `GeneratedNameStore.js` (preserving v1 localStorage migration) and `GitWireCodec.js` from `AgentManager.js`, and moves `App`, `ActivityPanel`, and `TopBar` cleanup onto an ordered, reentrancy-safe `DisposerRegistry` verified across 250 mode switches (`volatilePixels === 0`).
  - Decomposes `IsometricRenderer.js` (15,842 → 6,994 LOC), `WorldFrameRenderer.js` (five explicit passes: `prepareFrame`, `renderTerrainPass`, `renderEntitiesPass`, `renderAtmospherePass`, `renderOverlayPass`), `BuildingSprite.js` (7,997 → 4,895 LOC across `buildings/*Painters.js`, `BuildingLabels.js`, `BuildingLightSources.js`), and `AgentSprite.js` (10,179 → 5,778 LOC across `CodexEquipmentRenderer.js`, `AgentDrawPhases.js`, `AgentMotionController.js`) with thin prototype shims and exact zero-pixel WebGPU parity.
- **Runtime, WebGPU, wire, and hook hardening.**
  - Cuts pre-paint boot by 19 modules (`Motifs.js` direct default import), hardens `AudioEngine` graph recovery and `'interrupted'` timeout handling, and unifies `SignalDirector`/`BgmDirector` subscriptions in `SignalRoute.js` (`audio:probe` 338/338).
  - Fixes WebGPU candidate-device leaks, deduplicates overwritten pipelines, trims the HDR/P3 mark shader from 164 KB (198 functions) to 12.4 KB (17 functions) with zero WGSL errors, resolves the Frontier idle-forge ambient storm and Council Focus scrim DPR scaling, and restores clean Canvas layer eviction.
  - Hardens `server.js` WebSocket backpressure recovery (`drain` full-frame resync + bounded control queue + 1 MiB cap), adds explicit `scanning` state with a 2 s scan-stale grace, mtime-cached gzipped `/api/changelog`, `X-ClaudeVille-Request: 1` guard on `?force=1`, UTF-8 byte-sized git-event v2 delta replacement (cutting 40-event wire churn from 502 to 4 ops), and single-pass shared-row-safe `AgentManager` ingest.
  - Hardens provider adapters and hooks: `t3code` WAL-only 2 s floor + 128-entry LRU + `PRAGMA table_info` `SQLITE_BUSY` retry, `antigravity` index pruning and `EACCES` guards, `gemini` 16 MiB file cap, `usageQuota` OAuth/Claude backoff & account fingerprinting, Codex warm-cache MCP read ordering, unpriced OpenCode/OMP `Cost unavailable` provenance across Dashboard and Activity Panel, `App.js` REST-vs-WS retry race protection, and `claude-hook.cjs` Bash guard hardening.
- **Node 22.13+ ESM unification, structural DRY, and CI ratchets.**
  - Raises minimum Node to `>=22.13.0` (with an exact `22.13.0` CI job), removes the OpenCode `sqlite3` CLI fallback and dual-emitted `models.generated.cjs`, adds 404-blocked `claudeville/src/package.json` (`"type": "module"`) for zero-warning direct `require(esm)`, and compacts `models.generated.js` alongside shared `PaletteSwap.js`, `ColorMath.js`, `GpuWorldRendererShared.js`, `ToolHistoryView.js`, `BookOfLivesModel.js`, `TabWriteLease.js`, and `eventNames.js`.
  - Retires `TavernArcade.js` onto `OpenFront.js`, consolidates adapter/sprite/audio script libraries (`adapters/lib/`, `scripts/sprites/lib/{color,png}.mjs`), adds explicit 24-baker `npm run sprites:check-bakers`, and includes `CodexEquipmentRenderer.js` in `texel-transform-check.mjs`.
  - Adds ratcheted import-layer, tracked-Markdown link, and desktop `@media` width guardrails in `scripts/smoke/architecture.mjs`, strips 779 internal-only exports (leaving all five `TerrainArtifactStore` config namespaces untouched), and wires `npm run check:exports` (0 unused exports) into `validate:quick`.
- **Dead-code, asset, and audio pruning.**
  - Gzips golden `attribution.bin.gz` (−13.14 MiB), retires 22 stale sprite baselines, `world-pilot-characters`, 7 unused sprites, 28 blank character `.emissive.png`, 8 blank terrain sidecars, 13 one-off scripts, 18 silenced v0.69 audio voices (score/pitch-only), retired `DistrictRadianceCompute`/GI WGSL, `tools/model-roster.html`, dead aggregate `quota.enforced`, `observedSources`, projection-only fields, unused CSS variables/classes, and 285 LOC of legacy linear thought placement in `IsometricRenderer.js`.
  - Relocates WebGPU CPU oracles and pilot terrain into `scripts/tests/support/` and lazy-loads `WorldScenarios.js` behind `?sim=1`.
- **Test decoupling, shared harnesses, and parallel unit runner.**
  - Converts 20 brittle source-regex suites to live behavioral probes (`shader-probe.mjs`, `world-frame.mjs`), extracts four shared fixtures (`ws-test-client.mjs`, `dashboard-folio-dom.mjs`, `canvas-pixel-fixture.mjs`, `harbor-dom-fixture.mjs`), consolidates 10 milestone suites into 8 domain suites with 100% assertion preservation, adds `/m/` touch and five DPR scale checks to `render-smoke.mjs` with visible bucket polling, and introduces `scripts/tests/run-unit.mjs` splitting parallel and serial timing lanes to cut `npm run test:unit` wall time by 59% (~200 s → ~81 s).

Collected from commits `7f4ab814` through `78d8ede1`.

---

## v0.70.1 — *The Steward's Folio* · Dec 03, 2026

Rebuilds the right-side Building Panel into a full four-part **Building Sheet** across all nine village landmarks—replacing truncated headers and opaque capacity meters with walnut district crests, KPI strips, clickable villager rosters, and live building-specific domain cards.

- **Building Sheet architecture and header craft.**
  - Replaces the cramped single-line building header with a 70×70 walnut crest frame (`district-*` SVG at 4×), full 1–2 line wrapped Press Start 2P titles across all nine buildings, concise building taglines, and a valid `<dl>` 2- or 3-column KPI strip (`div > dt + dd`) with clickable focus targets for actionable counts (`NEEDS YOU`, `ERRORS`, `LIMITS`, `DISTRESS`).
  - Introduces pure, Node-tested `BuildingPanelModel` and signature-gated `BuildingPanelRenderer` modules alongside plain ID-based `IsometricRenderer.getBuildingPanelSnapshot()` snapshots, replacing the legacy raw-capacity view while preserving `BuildingInstrumentModel` arithmetic.
- **Live domain cards for every landmark.**
  - **Command Center:** Village-wide roll-call KPIs, `LONGEST WAITING` approval queue (preserving rank-0 `#1` petitioners and pending-tool icons), `CREWS & TEAMS` roll-up, and `IN THE HALL` roster.
  - **The Tavern:** 8-seat capacity strip (`SEATED`, `IDLE`, live `LONGEST` timer with clock-stable KPI signature), `AT THE TABLES` roster without stray `?` glyphs, and truthful empty states.
  - **Harbor Master:** Grouped per-repo quay ledger with 3 px repo rails and non-wrapping `N pending` lanes (`minmax(0, 1fr) max-content`), zero-commit failed-push preservation, `HarborFleetCard` focus-key restoration, and compact 2-line `RECENT SHIPMENTS` deduplicated per repo lane.
  - **Code Forge & Grand Lore Archive:** `ON THE ANVIL` and `MOST CONSULTED` file benches combining `workingSet` with active `currentTool` reads/writes, project-scoped canonical path keys so identically named files across repositories stay distinct, consistent `OVERLAPS` KPI parity with `pencil-double`/`pencil-single` cues and cross-building `read-write` peer chips, and concise over-capacity `(cap N)` brass cues.
  - **Task Board:** Reported per-session todo plan cards with repo-colored rails, 12-segment progress gauges, expandable phase disclosures, and `todosUpdatedAt` ordering matching the canvas.
  - **Token Mine (burn-only):** Focused strictly on token burn without duplicating Runic Tide-Terrace provider quotas—featuring `TODAY` and `BURN / HR` KPIs, `LIVE 60S ASSAY`, `BURN TODAY` project/provider breakdowns with cache reads, `TOP SESSIONS TODAY`, and `AT THE SEAM` visitors. Extends `SpendLedger` with non-enumerable `costState` and unpriced-token tracking so unpriced token burn never reports a false `~$0.00`.
  - **Portal Gate & Pharos Lighthouse:** Host-only Portal destination breakdown excluding unattributed calls from `HOSTS` and grouping known hosts before display redaction; Lighthouse `DISTRESS` / `PUSH FAIL` / `WATCHING` KPIs, static `BEACON` combining standing and recent failed push lanes with run-correlated CI checks, and `LOCAL WATCHTOWERS` health summary.
- **Lifecycle reliability, accessibility, pin strip, and `/m/` ergonomics.**
  - Coalesces building refreshes via visibility-guarded `requestAnimationFrame` with per-building event invalidation, hidden-tab first-paint deferral, independent Harbor pending vs. failed-push error isolation, 60 s expiry on cached Mine/Forge event fallbacks, collapsed `<details>` timer disposal, and scoped `data-focus-key` preservation across live updates.
  - Upgrades pinned agent cells in building mode to clickable `<button>` controls with full raw names (CSS-ellipsized) and active/pending tool icons, hides the pin strip on `/m/` portrait building sheets while raising chips and links to 44 px touch targets under `:root[data-cv-profile="mobile"]`, removes unused legacy `.activity-panel__instrument-*` CSS rules, and keeps 100-agent Forge updates under ~8 ms.

Collected from commits `5976b1ff` through `093525e9`.

---

## v0.70.0 — *The Admiralty's Chart* · Dec 03, 2026

A five-phase overhaul of ClaudeVille's Git Harbor—rebuilding offshore routing, open-sea reflections and occlusion, titan stack artwork, convoy formations, fleet inspection, story beats, and 4 Hz reducer performance from the keel up—alongside Claude wizards' behind-head arcane effort halos and DeepSeek push-bridge support for Hobotnica.

- **Open-sea harbor routing, shared departure clock, and inbound PR/pull cutters.**
  - Unifies departure timing under one piecewise `departureTimeline` / `planDepartureVoyage` clock (`CAST_OFF_MS` in `HarborState`), removing the 7.7 s zombie tail, preserving the 25 s failure indicator across all fallback paths, and matching cold/warm multi-push and linked-worktree history.
  - Charts four `< 11`-tile open-sea corridors around full offshore obstacle silhouettes (the Runic Tide-Terrace apron, 16-row opaque PNG bands for all eastern sea stacks, reef wreck, beacon rock, far shores, and all 7 buoys) with strict land-free routing and relocated buoys and horizon wildlife pockets.
  - Replaces red spray/whirlpool and mist fades with piecewise acceleration, `1.35×` force-push speed (`--force`, `--force-with-lease`, `--force-if-includes`) flying storm pennants on landed departures, open-water wake tapering, instant cast-off `defineMoment('medium')` beats, queued push summary cards (desktop 3 + overflow, `/m/` mobile 1 + sheet clearance), quiet offshore farewells on `ALPHA_QUANTA`, far-east inbound cutter entries with dedicated `exiting` status and shared `buildProjectedDockTargets`, and `fastVessel` animation gating.
- **Open-sea reflections, depth-sorted offshore rocks, night grading, and pixel-grammar craft.**
  - Aligns real-`CoastBake` open-sea reflection gates identically across WebGL2 GLSL, WebGPU WGSL, and Canvas 2D with cached coverage and WebGPU `planarMirrorFoot` parity (`100.000%` WebGPU vs. WebGL2 match across 1920×1080, 5120×1440, and high-DPR captures).
  - Promotes eastern sea stacks, the reef wreck, and beacon rock to standing depth-sorted drawables with a pre-light frame occlusion pass and native GPU `emissiveGate` lamp suppression behind occluding props and buildings.
  - Scopes C2 night grading strictly to `ungradedOverlay`, removes non-pixel-grammar strokes from `HarborTraffic`, and adds 2-step held heading turn beats on cast-off and boomerang apexes.
- **Titan stack NW views, keel-span collars, and 4-step Bayer dissolve.**
  - Authors 10-frame `[sw, nw]` strips and matching 10-frame emissive lamp sidecars for all six titan stacks (`stack5` through `stack50`, keeping `stack50` at `1970×143` under WebGL2's 2048 px cap and SW halves byte-identical) with unified `#91b2a8` keel waterlines and cleaned NW silhouettes.
  - Retires `pose.sink` in favor of frame-local 4-step whole-texel Bayer dissolve (`bayerDissolveStrip`) with bounded LRU caches and `revealStep`-gated lamps and marks, and draws moored foam collars (`hullCollarSpans`) per keel rather than bridging open water between multi-boat stacks.
- **Harbor formations, hull-mask picking, Fleet Cards, and chronicle beats.**
  - Hardens frozen launched packs, discovery-time late cargo, monotonic convoy speed, preserved dock tiers (`departTierKey`), per-branch multi-ref `pushRef`, and clearance-verified boomerang returns (`≥ 3.5 t` rejected / `≥ 2.0 t` cancelled).
  - Adds cross-population dock/roadstead occupancy checks, swing-padded roadstead rows with dynamic saturation search, head-relative pier caps with overflow bays, and combined echelon/sway clearance.
  - Introduces hull-local alpha-mask `hitTestShip` with hover/click depth parity, `under-way` and `pr-cutter` Fleet Card modes with 1 Hz refresh and dissolve handoff, repo-scoped publication evidence with sticky `"pushed"` Activity Panel states, per-`(repo, source, pr)` jetty check brackets, reserved z1 convoy lead plates, a dedicated `homeWaters` christening banner tier, `Keel Laid` commit-#1 milestones, and history-seeded `"Maiden Voyage"` cards.
- **Safe 4 Hz reducer gating, wake-up settlement, and harbor hygiene.**
  - Retires `SEA_LANES`, `setWaterRouteData`, `reversedTiles`, and write-only ship fields while unifying `HARBOR_LANE_NODES`, tier tables, and shared constants.
  - Gates the 4 Hz `reconcile` reducer on `nextLifecycleTransitionAt` (keeping all non-reducer observers active and idle recorded replay gated; 100 cached 4,800-event reconciles complete in ~4 ms), settles overdue ship/batch stages before matching fresh events on tab wake without backdating newly observed rewrites, anchors PR cutter exits to dwell deadlines, and fixes render-window and motion-record caching.
- **Claude behind-head arcane effort halo.**
  - Replaces the tall generic head effort crown on Claude wizard models (`Mythos`, `Fable`, `Opus`, `Sonnet`, and `Claude` base, leaving `Haiku` untouched) with a harmonized pixel-art arcane halo and emissive companion rendered behind the head on Layer 1 for `xhigh`, `max`, and `ultra` tiers across Canvas 2D, WebGL2, and WebGPU while keeping Dashboard effort crests intact.
- **Hobotnica push-bridge support for DeepSeek agents.**
  - Extends `hobotnicaPush.js` and `/api/portrait` to synthesize diskless DeepSeek (`deepseek-hbt-<id>`) villagers, session details, residency, and portrait model resolution alongside GLM push-bridge sessions.

Collected from commits `4fd31e8f` through `3725fa55`.

---

## Archive

Older releases (`v0.1.0–v0.69.8`) are archived in [`docs/changelog-archive.md`](docs/changelog-archive.md).
