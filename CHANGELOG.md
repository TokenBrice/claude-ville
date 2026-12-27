# ClaudeVille Changelog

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

## v0.69.8 — *The Alchemist's Prism* · Dec 01, 2026

Neon expresses reasoning effort through its own prismatic glass-rune language instead of the generic head crown, and idle villagers keep exclusive seats at the Tavern.

- **Neon prismatic effort indicator.** Removes the bulky generic `effortXhigh`/`effortMax`/`effortUltra` head crown from `gemini-4-neon` and `gemini-pro-orchestrator-neon` (across both body variants) while keeping effort labels and Dashboard badges. Scales Neon's authored `prism-arcs` and `lumen-core` emissive sidecars monotonically across reasoning tiers (`low` → `medium` → `high` → `xhigh`/`max`/`ultra`), and floats a compact starlight-cyan crystal prism pip (with its own emissive companion and subtle per-agent hover lift) centered above the head on `xhigh`, `max`, and `ultra` across Canvas 2D, WebGL2, and WebGPU.
- **Exclusive Tavern seating.** Prevents slow-tick batch visit-slot dispatch from overwriting rest-seat reservations for idle, completed, pint-waiting, and place-holding villagers when `VisitIntentManager` still holds a lingering intent. Guards `_allocateRestSeat` against live seated/resting sprites even after hidden-tab TTL expiry, preserves the 60 s place renewal TTL with reservation-ID verification and automatic seat reclaim on failure, and evicts any duplicate rest-seat claimants onto free seats.

Collected from commits `5764b1a8` through `0a212471`.

---

## v0.69.7 — *The Runic Isle* · Dec 01, 2026

The Runic Tide-Terrace moves onto its own offshore rocky island, winter grass blends cleanly along the main bridge, Antigravity weekly quota readings resolve grouped OAuth buckets, and Tavern patrons sit and sip cleanly through long waits.

- **Runic Tide-Island.** Moves the four-pillar Runic Tide-Terrace off the crowded Archive headland onto its own coastal tide-island northeast of the village (replacing `prop.farHamlet`) with carved cliffs, stone steps, a wooden jetty, winter-dormant turf, and summit `supportH` elevation so the pillars sit cleanly atop the terrace in WebGPU Frontier `depth32float` mode without stray open-sea shadow casts.
- **Winter bridge turf.** Remaps the central civic bridge's grass pads onto the dormant winter meadow ramp (`grassDormant`) in `PropWinter` so they no longer clash with winter ground.
- **Antigravity Gemini weekly quota readings.** Parses nested `groups[].buckets` payloads and sends the `antigravity/cli/1.5.13` user-agent on OAuth quota requests so Gemini weekly readings report alongside the shared pool.
- **Tavern seating and long-wait sips.** Fixes Neon's Tavern seating and drinking sprites, lets beer-garden trestle boards occlude seated legs naturally instead of hard-clipping at the seat line, and keeps long-waiting patrons taking periodic sips between resting their tankard.

Collected from commits `128cd24e` through `a0e93ee7`.

---

## v0.69.6 — *The Tavern Muster* · Nov 29, 2026

ClaudeVille follows Hobotnica sessions more naturally and keeps Tavern patrons visible in WebGPU Frontier mode.

- **Hobotnica team names and activity.** Villagers display reported team names, and status timers use the last turn activity when Hobotnica supplies it. Background metadata refreshes no longer make those turns look recent.
- **Mood tints for portraits.** The local portrait API can tint villager portraits for working, reviewing, blocked, paused, and done states.
- **Smooth follow from Hobotnica.** Hobotnica can select a villager and use the village camera’s normal follow motion without an immediate jump.
- **Visible Tavern patrons.** The WebGPU Frontier renderer keeps villagers visible at the indoor bar stools and on the open floor while preserving occlusion behind the arcade posts.

Collected from commits `75260af2` through `042cba7d`.

---

## v0.69.5 — *The Watchkeeper's Ledger* · Nov 29, 2026

ClaudeVille tracks Hobotnica orchestrators and finished GLM runs more accurately.

- **Hobotnica orchestrators stay visible between runs.** When a run completes, fails, or is interrupted, the orchestrator stays on the roster while the session is still active, including while delegates continue working.
- **Finished GLM runs age out correctly.** Refreshing thread metadata no longer makes a finished GLM run appear recently active. ClaudeVille uses the run's own activity timestamps after it ends.

---

## v0.69.4 — *The Limner's Brazier* · Nov 28, 2026

- **Zero-dependency server-side villager portrait renderer and loopback API.** Adds `portraitRenderer.js` — a pure-Node PNG decoder/encoder (with CRC32 chunk verification and bounded dimensions), YAML manifest reader, and sprite portrait renderer matching `ModelVisualIdentity` / `Compositor` / `AgentLayerRecords` / `AvatarCanvas` pixel-for-pixel across all 40 characters (including robe variants and team/agent trim accents) with bounded LRU caches. Exposes loopback `GET`/`HEAD` `/api/portrait/status` and `/api/portrait` with live session resolution, `X-ClaudeVille-Identity` (`matched`/`fallback`), strong `ETag` / `304` revalidation, `nosniff`, path-traversal guards, and `portraitApi` / `assetVersion` metadata on Hobotnica ingest acknowledgements.
- **Steady firelight on Command Hall and palette-ramp facades.** Eliminates rapid 140 ms facade strobing on Command Hall (and other firelit `paletteRamp` landmarks) when `fireBreath` stepped `rampShare` across the discrete `0.14` / `0.45` course thresholds. Propagates `fireBreath` through `PostFxFeed`, packs a 12-bit breath factor into unused `u_lightData` row-3 flag bits `8..19` in `GpuFrameState`, evaluates discrete ramp courses on steady intensity while modulating lit ramp colours smoothly (`mix(color, rampLit, rampBreath)`) identically in WebGL2 GLSL and WebGPU WGSL, and keeps `GroundRadiance` breath unscaling aligned after `reach` radius scaling.

---

## v0.69.3 — *The Tollbridge Charter* · Nov 28, 2026

- **Hybrid bridge circulation and deadlock-free crossings.** Adds an allocation-free `BridgeTrafficController` with dedicated two-way lanes on the central river bridge, alternating platoon locks on narrow spans (`west-river-plank`, `command-pond-plank`, `north-farm-bridge`), anti-starvation wave/time draining, stall hold-release escape, and T-junction courtesy/drain at `(18, 22)`. Pairs with continuous non-dock `±0.35`-tile `WalkClearance` bridge ramp boxes, corridor-aware `ORCA_BRIDGE_PASS_RADIUS` in `CrowdOrca`, real terrain `supportHeight` elevation planes, strict total-order bridge zipper ranking, lateral-peel-preserving right-of-way, and capacity-aware span congestion spillover in `VisitTileAllocator` and `Pathfinder`.
- **Hobotnica SQLite session names, lineage, GLM discovery, and prompt cleanup.** Extends `t3code.js` with per-path cached read-only queries against `$HOBOTNICA_HOME/userdata/statev2.sqlite` (`~/.local/share/hobotnica/userdata/statev2.sqlite`) so renamed Hobotnica threads display their given name with `userNamed: true` across Antigravity, Claude (`entrypoint: 'hobotnica'`), Codex, and GLM (`glm-acp`) — alongside cross-provider delegate lineage, `backgroundPending`, Antigravity `.db` root-lock liveness, and Hobotnica OAuth token discovery in `usageQuota.js`, while keeping Hobotnica Antigravity roots strictly isolated from stock `~/.t3`. Updates `hobotnicaPush.js` to preserve disk `userNamed` titles and honor push `titleRenamed`, and strips nested `<USER_REQUEST>` / `<hobotnica_instructions>` / `<runtime_info>` wrappers (including compact-transcript truncations) from `lastPrompt`.

---

## v0.69.2 — *The Bridgewarden's Bell* · Nov 28, 2026

- **Hobotnica push bridge (`hobotnica-telemetry.v1`).** Adds an instance-scoped, in-memory helper-plus-fold (`hobotnicaPush.js`) fed by `POST /api/ingest/hobotnica` with fail-closed `0600` bridge-token authentication (`userdata/secrets/claudeville-bridge-token`, checking owner UID and non-symlink parent/file paths). Overlays live telemetry onto disk-backed Claude, Codex, Antigravity, and GLM sessions by canonical ID (preserving disk artifacts and holding pre-native sessions without phantom villagers), resolves cross-provider wave lineage (`parentSessionId`, `rootSessionId`, `waveId`, `teamName: null`), handles two-delta `supersedes` handoffs via bounded tombstones, gates Bell Lane alerts on `waitAudience: "operator"`, canonicalizes in-project `workingSet` file paths (dropping `exec` shell commands and backfilling missing project paths), and expires stale/dropped overlays at 30 s / 60 s while keeping overlaid disk approvals resident.
- **Diskless GLM villagers and Hobotnica Antigravity discovery.** Synthesizes diskless GLM ACP sessions as `zai-hbt-<id>` villagers with `agent.zai.glm` sprites and bounded push-backed session details (`/api/session-detail` and `/api/session-details`), and discovers Hobotnica `antigravity-acp` roots under `$HOBOTNICA_HOME` without querying stock `~/.t3` SQLite lineage.
- **Bidirectional Hobotnica focus.** Adds `POST /api/focus` (pushing outbound WebSocket `focus` frames and `#agent=` deep-link / `hashchange` framing), inbound WebSocket `focus-external` loopback relay to Hobotnica's `/api/cockpit/focus` (with 500 ms rate-limiting, single in-flight guard, and accurate cockpit/bridge error toasts), and `"Open in Hobotnica ↗"` actions in the Activity Panel header, Dashboard cards, and Bell Lane call cards.
- **Reproducible CI timing and test isolation.** Runs unit test files serially (`--test-concurrency=1`), uses deterministic clocks in frame-timing and sunset color-script tests, measures worst terrain-bake slices per phase across replays, and strips host Hobotnica environment overrides in isolated test harnesses.

---

## v0.69.1 — *The Lamplighter’s Round* · Nov 28, 2026

- **Smoother night overviews.** Lamp pools reuse identical rasters and water updates only the areas that change. In three warmed desktop Chrome runs with 17 working villagers, the Canvas overview rose from 5.53 to 52.79 paints per second. The 95th-percentile gap between paints fell from 214.2 to 32.1 ms, and close zoom held at about 60 paints per second.
- **Villagers stay visible at survey zoom.** WebGPU and WebGL2 draw villagers, hats and ground marks at their current positions through zoom changes. A dropped GPU frame can fall back to a complete Canvas village. The active forge now holds a steady glow, and neighboring lamps no longer pick up stray bloom.
- **Less graphics memory and upload traffic.** Buildings and props can use the village atlas without loading two unused character sheets onto the GPU. The fully lit high-DPR survey stayed within the 160 MiB GPU budget. Stormy harbors also draw reflections in fewer passes.
- **Faster session updates.** Codex scans long turn histories once on startup. In a 32 MiB test the scan fell from about six seconds to 94 ms. The Dashboard and closed connection and spending panels skip duplicate updates and show current data when opened.

---

## v0.69.0.1 · Nov 27, 2026 — Hotfix

- **Building shadows and ground decals stay rock-solid while zooming on WebGPU.** Eliminates frame-to-frame shadow jumping, flickering bands, and raised-terrace shadow drop-outs in the WebGPU Frontier `surfaceDepth` pass (`SURFACE_DEPTH_WGSL`). Ground-layer decals (`ground:shade`, building/tree/villager casts, cues, rings, reflections, haze, fog, and terrain-baked cache overlays with `footY == -1` and `writesDepth == false`) now pass cleanly without writing to `depth32float`, preserving terrain terrace depths intact while preventing cross-quad depth fighting at fractional zooms and depth rejection on raised terraces.
- **Coplanar prop legs and building aprons stop clipping at fractional zooms.** Reconstructs `depthY` from `@builtin(position)` and frame uniforms instead of quad-interpolated `in.world.y`, guards the `footY == -1` sentinel north of `world.y = -1`, and offsets non-terrain standing sprites by `+1/128` rank ahead of flat terrain (keeping prop legs below `footY`, such as Tavern benches, and `surfacePage` aprons clear of terrain while remaining strictly below one H16 height step).

---

## v0.69.0 — *The Four Staves* · Nov 27, 2026

Four carved stone staves replace the Hourglass Belfry on the northwest headland, Dashboard gains a dedicated four-provider Weekly Limits rail, T3 Code sessions (including GLM-5.4 subagents, idle Neon orchestrators, and tasklists) land natively in the village, audio settles into a calmer urgent-only signal diet with a pure *Town band only* preset, Settings consolidates into four clean sections with an *Idyllic* clear sky, and the Hall of Lives crash is gone.

- **Modular 4-Pillar Runic Tide-Terrace and 4-Provider Weekly Limits.**
  - Replaces the two-face Hourglass Belfry with an octagonal flagstone sundial terrace and four spaced carved stone-and-crystal pillars tracking **Claude**, **Codex**, **GLM**, and **Antigravity** weekly quotas left — with unified OKLab-compliant Tier-B house hues, night crystal glow, dark inset unknown shrouds, horizontal `LIMIT` wax seals, winter snow drifts, per-pillar hover plates, and a click-to-open terrace-clear **Quota Ledger** card.
  - Extends `/api/usage` (`usageQuota.js`) with **GLM / z.AI** (`api.z.ai/api/monitor/usage/quota/limit` with strict allowlist, SV-7 backoff, and header credential validation), **Antigravity** (zero-network `~/.t3/caches/antigravity.json` primary with Gemini Weekly + 3P Shared windows and OAuth rotation-safe fallback), and separate **Codex** weekly vs 5-hour windows.
  - Moves all four weekly limits into a dedicated compact **Dashboard Quota Rail** (`WEEKLY LIMITS` eyebrow, unified `% left` 12-segment bars, Claude `sevenDay` fallback, error-first 1280px badges, and `/m/` mobile wrapping).
- **Full T3 Code support (`GLM-5.4`, orchestrator liveness, delegate lineage, and Taskboard).**
  - Discovers T3 Code **`glm-5.4`** (`glm-acp-agent` / `acpRegistry_glm_agent`) subagents from SQL-bounded T3 SQLite queries and `~/.local/state/glm-acp-agent/sessions/` (filtering empty capability probes and archived runs, extracting uncached tokens and `todowrite` checklists).
  - Keeps idle and crew-waiting **Antigravity / Neon** root orchestrators alive while their `agy acp` process holds `conversations/*.db`, scopes active runs strictly to the active attempt, fixes `parentConvId` and cross-provider `backgroundPending`, and tethers Claude, Codex, Antigravity, and GLM T3 delegates to their parents.
  - Brings T3 Code tasklists onto the World Taskboard by parsing Antigravity `update_steps`, GLM `todowrite`, real Claude `TodoWrite` `content` items, and `TaskCreate`/`TaskUpdate` `tool_result` ID correlation + `~/.claude/tasks/` mirroring.
- **Speech display modes and Idyllic sky.**
  - Adds a 4-mode **Speech bubbles** setting (*Zoom-adaptive*, *Above agents*, *Bottom-left stream*, *Both*) with compact overlap-free overview bubbles when heavily zoomed out, full-width `READ (B)`, speaker name attribution in the bottom-left `SPOKEN` strip, and phantom hit-rect fixes.
  - Adds **Idyllic** to **Village sky** (*Modeled*, *Real sky*, *Idyllic*): strictly offline clear weather with light fair-weather clouds and balmy frost-free winter nights while preserving the full real day/night cycle, moon and lunar tide, eclipses, aurora, and seasonal foliage.
- **Audio calm signal diet, *Town band only*, and consolidated Settings.**
  - Adds a fourth audio preset, **Town band only**, for continuous Isle Band music with zero signal bells (switching seamlessly with *Town band* without restarting the song, 800 ms fade on Hush/Quiet Hours, keeping OS Desktop Alerts unmuted, and fixing hidden-tab `mayStart` bell-state so active signals never double-ring).
  - Refocuses *Signals* and *Town band* onto actionable alerts only (*Needs you*, *Error*, *Limit*, *Reminders*, and lost server link), silencing noisy routine/outcome/scenery chimes and keeping automatic captions on signals only.
  - Removes inaudible **Town band voice** (locking to Isle Band and stripping unused chip synth) and **Tone**, drops redundant *Automatic camera* and *Collapse sidebar* checkboxes from Settings, reorganizes Settings into four clean sections with collapsible drawers, and fixes **Watchtowers** always reporting *"No providers were reported."* (caused by an unbound `window.fetch` call masked by the 1 Hz refresh timer).
- **Hall of Lives crash, leak, and lineage fixes.**
  - Eliminates the Chromium renderer OOM crash when opening Hall of Lives by caching a single `Intl.DateTimeFormat`, bounding timestamps, slicing top-3 chapters before formatting, adding a `5,000`-row `biographies` cap and cursor-paginated reads (`40` rows + *Show more*), releasing `AvatarCanvas` instances and backing stores via `Modal` `onClose`, and restricting durable `named:*` lineages to user-named, team-named, and project leads (including native Antigravity `/rename`).
- **New ClaudeVille icon.**
  - Updates the ClaudeVille brand icon to Fable's portrait.

---

## v0.68.0 — *The Woven Isle* · Nov 26, 2026

A seven-wave visual, architectural, and chronicle milestone that rebuilds ClaudeVille's ground, water, sky, lighting, village life, crowd motion, and daily memory from the texel up while preserving the zero-build Node and vanilla ES-module runtime.

- **Sculpted terraces and lagoon spillway.**
  - Five authored elevation sites — Command Keep Rise (`+8`), Archive Terrace (`+16`), Windmill Knoll (`+8`), Lighthouse Headland (`+8`), and rock-strata West Sea Cliffs (`+24`) — share one `SurfaceProjection` model across terrain baking, picking, lighting, rain receivers, volumetric shafts, and `(tile, surfaceId)` pathfinding and replay trails.
  - Eight-riser stone stair flights and wall-height corner quoins (`TerraceWallPattern.js`) share masonry courses, coping highlights, and contact rows directly with the ground bake on every paved approach.
  - A raised four-tile millpond basin spills 17 px down an animated isometric stone sluice into the lower Harbor canal, feeding live splash ripples on WebGPU.
- **WebGPU-First Frontier tier (with dignified WebGL2 and Canvas2D fallbacks).**
  - Planar water mirror reflections (with Harbor underside proxy and waterline tie-breaking), a 30 Hz ripple compute solver, `surface-v1` per-texel depth ordering, a 20 Hz obstacle-sheltered wind compute field, and depth-tested Bayer volumetric light shafts run inside a unified `72 B` GPU record ABI with automatic quality shedding and strict VRAM caps.
  - Zero-LSB shader palette-LUT recoloring (`64×256`) and layered sprite channels preserve pixel-exact parity across backends.
- **Artisanal ground, water, diurnal lighting, and four-season phenology.**
  - `1×1` baked village ground with sunken banks, Forge mossy quay, a four-stop river, quiet sea with cumulus stamps, and contact reflections (`TerrainArtifactStore` v3).
  - Face-keyed golden-hour and moonlight rim lighting, Afterglow and Blue Hour transitions, pixel-grammar sky, storm curtains, time-tinted fog, puddle ripples, and four-season turf, marcescent shed, icicles, and lagoon rim ice.
- **Living village craft, open-front Forge, and lifted-roof cutaways.**
  - The Forge opens onto a real two-arch open-front stone arcade revealing its recessed hearth, flagstone floor, and anvil, while Command, Archive, and Harbor lift cleanly with 4-layer Bayer cutaways.
  - Forty-two Shadow-Theatre window panes, ScoreTap visual beat syncing village work gestures and smoke to the sounding Town Band, carried artifacts, earned patina, squall shelter routing, and snow/wet-sand footprints bring sessions to life without text clutter.
  - Numeric 16-sink flow fields, an allocation-free 2D ORCA crowd solver with 12 px vertical terrace isolation, and shared-grid visit-slot and label auctions eliminate walker deadlocks and overlapping callouts in busy crowds.
- **Keep-at-Night chrome, Inspection Glass, Theatre, Council Focus, and `/strip/`.**
  - A disciplined Signage Diet pairs with Theatre Mode (`H`), the circular Inspection Glass (`G`), Council Focus (`C`), an isolated `/strip/` Promenade Rail profile, a compact 3-Tab Keep Activity Folio, and denser Dashboard styling.
  - The Chronicle gains a 24-hour Sun-Arc ribbon, a Retold replay scrubber with chapters and pins, and a zero-PII Postcard and Tapestry Studio.
- **The Loom of Days.**
  - Every recorded day weaves into a 24-hour Bayeux frieze (`96×72` per hour panel) rendered with cached `14×16` model miniatures, event stamps, repo pennants, sky borders, and honest bare-warp uncovered quarters (zero horizontal weft, zero text calls).
  - Live `coverage:<dateKey>` and `sky:<dateKey>` meta persistence (`DB_VERSION = 7`) powers the auto-scrolled Chronicle modal frieze, deterministic zero-PII Scroll PNG export, the `1152×216` Tapestry Loom band, and the sheared `48×36` rear-wall panel inside the Archive cutaway.
- **Evensong, real lunar tide, and 2026–2027 astronomical sky keys.**
  - At the 21:00 chime, Evensong composes a deterministic 16-bar score from the day's verified commits, pushes, releases, and open errors (closing on the same four states as the Loom), backed by an offline 10-day loudness-gated listening harness (`scripts/audio/evensong-harness.mjs`).
  - A real equilibrium lunar tide (for the site's longitude, not a prediction for a real harbour) drives moored hull and reflection contact, `clamp(1 - L, 0, 3)` quay wet courses with high-water dry-stone masking, and a spring-low (`h <= -0.92`) World Ash sandbar spit.
  - Astronomical sky keys add Lantern Night, Solstice Belfry Alignments, and 2026–2027 lunar and solar eclipses (including the 2027-02-06 annular eclipse and coarse solar-track visibility regions), reflected into GPU puddles.
- **Verification and craft guardrails.**
  - Adds the `Shift+O` debug overlay, ratcheted `art:gate` pixel-craft metrics, and a frozen-frame WebGPU `visual:gate` harness enforced in CI.

---

## v0.67.2 — *The Herald's Echo* · Nov 25, 2026

A thread you renamed in T3 Code now keeps its name under its villager at every zoom, as a Claude Code `/rename` has since v0.65.7. T3 Code hands its thread titles to the agents it runs as automatic names, so ClaudeVille could not tell your names from generated ones, and an Antigravity thread showed no name at all.

- **Your T3 Code names stay on.** T3 Code marks a thread you renamed with `titleRenamed` in its state database, `~/.t3/userdata/statev2.sqlite`. ClaudeVille reads that flag read-only through `node:sqlite` and passes it on as `userNamed`, so the name stays at overview zoom, while another agent is selected or framed, and inside a busy crowd.
- **Claude and Antigravity threads alike.** A Claude Code session T3 Code runs (registry `entrypoint: "t3-code"`) and an Antigravity thread both show the thread's current title, so a rename made after the session started shows too.
- **Only names you chose.** Titles T3 Code generates, delegate task titles included, keep the zoom and crowd rule, and a Claude Code `/rename` still wins over the T3 title.

---

## v0.67.1 — *The Indigo Mist* · Nov 24, 2026

The night, fine-tuned by hand: thirteen picks from a side-by-side board of the remaining night taste calls, each chosen from identical frames rendered off, half and full.

- **A deeper, cleaner night sky and sea.**
  - Moonlight loses its green cast, so stone, plaster and leaves read silver-blue instead of olive (night `highlightTint` [0.96, 1.04, 1.02] → [0.92, 0.97, 1.04]).
  - The small hours sit a step below the evening: 02:00 is about 2 L\* darker than 22:00 (deep-night exposure `moonlit(0.53, 0.55)` → `moonlit(0.49, 0.51)`).
  - Clear nights lose the overcast haze that veiled the north of the island (clear-night haze 0.06 from 0.35, as on a clear day).
  - Night water keeps a deep indigo instead of slate (clear-night water saturation cap 0.37 → 0.52; storms stay 0.37).
  - Rain nights keep their colour instead of washing out twice (the weather desaturation eases to 45 % at night).
- **Mist on the water.** A low radiation mist drifts over the sea, lagoon and river on clear nights, and waterfront lamps wear stepped halos in it. Land stays clear, so villagers keep crisp.
- **A quieter shore.** Night foam and dry sand darken (by 22 % and 16 %), so the coast stops ringing the island in pale grey. Lit pools keep their full colour.
- **Warmer light.**
  - Lamp pools keep warm outer rings instead of fading to grey, at the same brightness.
  - Street lamp heads, the Forge fire and the Mine lamps glow: their emissive layers are repainted and the world atlas re-baked (`assetVersion` `2026-11-24-night-emitters`).
  - Worked rooms read from the default camera: a lit room lays a larger, firmer pool (radius 35 + 2.4√area, floor 0.61).
  - Villagers' carried lanterns read at every zoom, and walking carriers keep their light first when the budget is tight.
  - The Lighthouse keeper's cottage keeps a small hearth light at its door on the lamp clock.
- **A calmer Portal.** The Portal's night glow drops by 30 %, so the lit village centre draws the first glance.
- **Golden hours recalibrated** for the mist and clearer air; noon is unchanged on every backend.

Not taken this round, kept on record: a softer bloom halo, ground light bounce, and light columns on the open sea.

---

## v0.67.0 — *The Lamplit Watch* · Nov 24, 2026

The village at night, re-lit: a darker sky and sea for the lamps to read against, wider warm pools, windows that glow like glass, and a Lighthouse that flashes instead of painting a beam. An eleven-reviewer night review across four model families found the night was a dimmed day; this release acts on its consensus.

- **A real night.** At 22:00 the island keeps about half its noon light instead of two thirds (exposure 0.756 → 0.61, gamma 1.01 → 1.10, `GRADE_AMBIENT_FLOOR` 0.52 → 0.42), and the night sea sits 18 % darker so the land stands above it. In the default frame mean lightness falls from L\* 28 to 21 while the warm-lit area nearly doubles (2.75 % → 5.3 %). Noon, golden hour and blue hour are unchanged.
- **Lamps that light the street.**
  - At deep night every lamp, brazier, window and lantern reaches 1.5× further at 1.2× the intensity (`SOURCE_ENERGY_BUCKETS` `reach`/`gain`, half a step at lamplight), and night bloom rises from 0.30 to 0.58.
  - Six new lamp posts reach the dark north, east and south of the island.
  - Command's gate braziers and the Harbor quay lantern light their steps and quay on the lamp clock, as documented, not only while someone works inside.
- **Windows that glow.** A lit pane lands on its authored amber instead of its dark slate glass (a Command pane goes from L\* 54 to 88).
- **An inhabited night.** Each empty work building keeps one dim keeper pane after lamp-lighting, and a session on its way lights its room at 60 % before its villager arrives. A fully lit window still means work inside.
- **Moon and sky.**
  - The moon road is a silver column on the sea (strip p95 L\* 34 → 68), and a full moon keeps a quarter of the starlight.
  - The moon and stars draw once, stars stay above the horizon, the moon halo is a stepped ring, and the aurora no longer covers the moon.
  - Villagers take a one-texel cool moonlight rim on the GPU backends.
- **The Pharos shows a light, not a beam.** The descending beam and its sea cone are gone on every backend. The lantern flashes every 6 s (Fl 6 s) with an edge-on flare at lamp height, longer in fog, and its water column, now warm amber, flashes with it. While an agent keeps a watch there it flashes twice (Fl(2)). Reduced motion shows a steady lamp.
- **Fixes.**
  - Lit street lamps reached the GPU a second time as 14 px lights that outranked the real pools and evicted them at reduced quality.
  - HDR displays keep half the night bloom instead of none.
  - The Canvas world applies the grade's gamma and emits windows at the GPU's strength.
  - Night evidence captures (`verify:render`, the marketing capture) pin full quality and wait for villagers to reach their rooms.
- **Budgets and baselines.** The light tiles hold 24 lights with 24 reserved lamp slots (from 16 and 12). Golden hours are recalibrated for the darker night on all three backends, and the README screenshots are refreshed.

Relaxations by operator decision (2026-11-24), each documented where it lives:

- **Night grade:** the velvet night target and `GRADE_AMBIENT_FLOOR` 0.52 → 0.42.
- **Midnight-oil rooms:** keeper (0.40) and routing (0.6) tiers beside worked rooms.
- **Light envelope:** deep-night reach 1.5 and gain 1.2 apply after the halo caps.
- **Night water:** the L1-4 night drop rises from 10 % to 18 %.
- **Lighthouse:** the beam contract (0.8, 2.7) becomes the light characteristic.

---

## v0.66.1 — *The Tempered Tide* · Nov 24, 2026

The Sunlit Isle's sea and noon light, toned back so the island stands clear of the water again.

- **A calmer sea.**
  - Sunlit open water lifts one palette stop instead of two, so it sits a value step below the meadows instead of level with them (noon OKLCH lightness 0.59 → 0.47, grass 0.61).
  - The turquoise shallows keep their lightness and hue at a quarter less chroma, and their ring narrows (`DEPTH_BOUNDS` 0.42–3.40 tiles, from 0.55–3.90): it covers 15 % of a noon frame instead of 23 %.
  - Daytime water saturation is capped at 0.44, down from 0.48. Night and storm water are unchanged.
- **A softer noon.** The clear noon grade eases to exposure 1.08, saturation 1.03 and a 0.16 vignette (from 1.16, 1.06 and 0.10). Days stay warm and sunny without reading overexposed.
- **One terrain rebake.** The terrain bake version moves to `cv0.66-terrain-16`, so browsers rebuild their cached water on the next load.
- **Golden hours recalibrated.** The committed brightness curve is re-recorded; it had already drifted after the v0.66.0 layout merges.

Relaxations eased back by operator decision (2026-11-24), each documented where it lives:

- **Look strengths:** `sea1` back to 0.5.
- **Water:** V6 daytime water saturation 0.44.

---

## v0.66.0.1 · Nov 24, 2026 — Hotfix

- **GLM 5.4 and cross-provider context ceilings read truthfully.** GLM MCP threads running `glm-5.4` showed a `200.0K` context ceiling because `glm.js` delegated transcript projection and token usage through `claude.js` under the `'claude'` provider, and `contextWindowForModel` fell back to Claude's 200K default whenever a cross-provider model missed an explicit row. `glm.js` now passes `'zai'` on both the session and detail paths, and `contextWindowForModel` resolves a model's row and inferred vendor default before falling back to a hosting harness's provider default (leaving unknown generic models `null`).
- **Audited model registry context windows (revision `2026-11-24`).** Verified every model row in `claudeville/src/config/models.json` against vendor documentation and the local `~/.omp/agent/models.db` and `~/.codex/models_cache.json` catalogs, reusing existing family sprites (no new sprites):
  - **z.AI / GLM:** Added `zai.glm-5-4` (`glm-5-4`, `GLM 5.4`, `agent.zai.glm` + `.b`, 1M context; provisionally carries GLM 5.3's `$1.40 / $4.40 / $0.26` per-MTok rates while GLM 5.4 launches on GLM Coding Plans ahead of standalone Model API pricing), `zai.glm-5-2` (1M), and legacy 200K rows (`zai.glm-5-1`, `zai.glm-5-turbo`/`glm-5v-turbo`, `zai.glm-4-7`/`glm-4-6`). Unlisted future GLM models continue falling back to `defaults.zai` (1M).
  - **Codex / OpenAI:** Aligned `gpt-5.6-*` (from 372K), `gpt-5.5` and `gpt-5.4` (from 258.4K), and newly added `codex.gpt-6-1-terra` (`gpt-6-1-terra`, `agent.codex.gpt56terra`, `$1 / $5 / $0.05 / $1.25`) to 1.05M; corrected `gpt-5.3-codex-spark` to 128K and `gpt-5` / `gpt-5.3` / `gpt-5.3-codex` to 400K. Live Codex CLI rollouts continue overriding with their observed `model_context_window`, and `defaults.codex` keeps 258.4K for unlisted CLI slugs.
  - **DeepSeek:** Corrected `deepseek.v4-flash` from 256K to 1M (`deepseek.flash`, `deepseek.v4-pro` at 1M and legacy `deepseek.reasoner` at 128K unchanged).
  - **Grok / xAI:** Corrected `grok.4-3` to 1M and base `grok.4` to 256K; added `grok.4-7` and `grok.4-6` (500K, `$2 / $6 / $0.50`), `grok.4-20` (1M, `$1.25 / $2.50 / $0.20`), `grok.4-20-beta` (2M, `$1.25 / $2.50 / $0.20`), and `grok.4-fast`/`grok-4-1-fast` (2M, `$0.20 / $0.50 / $0.05`), all reusing `agent.grok.base`.
  - **Kimi / Moonshot:** Added `kimi.k3-1-pro` (1M, `$2 / $10 / $0.20 / $2`) and `kimi.k3` (1M, `$3 / $15 / $0.30 / $3`), reusing `agent.kimi.base`.
- **Adapters unified on the canonical registry.** `grok.js`, `gemini.js` (fixing a regex that missed `gemini-4-*`), `opencode.js`, `deepseek.js`, and `kimi.js` (when config omits `max_context_size`) now consult `contextWindowForModel` instead of divergent hardcoded limits.

---

## v0.66.0 — *The Sunlit Isle* · Nov 23, 2026

A visual overhaul you can see in an ordinary daytime frame. Sixteen exploration lanes found what kept the village looking flat, and sixteen build lanes changed it. Nearly every change lifts a limit on art the village already had.

- **No more clipping.**
  - **Walls, steps and water.** Villagers no longer stand in or walk through building walls, steps, roofs or water. Walkability is a continuous clearance test, not a rounded tile. South-east walls are excluded. Wall-hugging and roof-hidden slots moved into the open, and the village gate lanes are centred on the arch.
  - **Draw order.** Every landmark, the Forge and Mine included, occludes along its sloped front edges in 16 px columns, so a villager is drawn in front of or behind a building where it stands.
  - **Bridges, trees and labels.** The central bridge has a full parapet occluder, and trees sort whole. Hidden villagers' names stay hidden. A hidden selected villager shows a crisp pixel x-ray; occluded workers show a faint one.
  - **Routes.** Scenic routes keep their bridge landings, and walkers no longer cross the lily pond.
- **Crowds.**
  - Subagents leave the Portal in two spaced files instead of a frozen pile.
  - Walkers step round standing coworkers.
  - The Command queue stands in spaced rows.
- **Bigger, clearer villagers.**
  - AUTO and villager follow rest at zoom 2 on 1080p and 1440p screens, so villagers are twice the size.
  - Any click, drag or key during a glide settles on a crisp zoom.
  - 150 % displays gain whole-island and zoom-2 rungs.
  - Daytime outlines are solid, and sunlight reaches villagers.
  - The selection ring is gold, and working and waiting villagers carry ground arcs.
- **You can see the work.**
  - A tool icon rides over every working villager at zoom 1–2, and the sidebar names the active tool.
  - Workers play their strike, tinker or gaze animation for the whole tool call.
  - Reading and searching any file goes to the Archive.
  - READ mode shows real verbs, with no `OTHER` and no doubled counts.
- **Sunlit days, blue water.**
  - Clear noon reads as sunshine: a warm key light, cool visible shadows, and no daytime sun-band penalty.
  - Daytime water is coastal blue with turquoise shallows, shimmer at the default zoom and rolling swells.
  - Night and storm keep their mood.
- **A living village.**
  - Seated and queued villagers move gently, and readers no longer flip pages in lockstep. Celebrations play.
  - The Forge dog, the Archive cat and the hen roam at zoom 1, alongside more birds.
  - Clear days carry cloud shadows, the air carries seasonal petals and leaves, and dolphins and a whale pass in the visible sea.
  - Busy buildings fly solid pennants, light their occupied windows by day and throw bigger work sparks. An empty Forge banks its fire.
- **A fuller island.**
  - Reconnected roads and a plank footbridge to the north farm, so villagers stroll to the farm and windmill.
  - A plaza fountain, and fifteen once-unused props.
  - Tall trees, richer meadows and offshore scenery in view.
  - The Hourglass Belfry stands on its own on the west tip, and the village keeps only two unnamed buildings: the Belfry and the windmill.
  - Cleaner art: no rail scar across the Mine, no stray blob on the Archive, and lamps painted dark by day, lit only by their glow at night.
  - Seven more bodies have a run gait: Sol-b, Luna-b, Astra ×2, GLM ×2 and DeepSeek Flash high.
- **Fixes.**
  - Thought bubbles and Harbor plates stay on screen.
  - The onboarding card and toasts no longer cover plaques.
  - Chronicle banners render on the GPU paths.
  - Overcast no longer rains.
  - Fog covers land.
  - The south-east cliff seam is gone.
  - Dashboard headers count folded subagents, filter chips stay visible at 1440 px, and the columns align.

Rules relaxed by operator decision (2026-11-23), each documented where it lives:

- **Look strengths:** `sd3` and `sea1` set to 1.
- **Building windows:** M15 day windows for occupied rooms.
- **Water:** V6 daytime water saturation 0.48.
- **Motion budget:** static sit and wait poses, the ritual cap on body strips, and the wildlife, drift and cloud caps.
- **Camera:** the Auto zoom cap.
- **Overlays:** the MarkGovernor tier for pennants.
- **Plaza:** the no-fixture plaza rule.

---

## v0.65.7.2 · Nov 23, 2026 — Hotfix

- **T3 Code delegates group under the agent that started them.** Since v0.65.7.1 the Antigravity agents T3 Code starts with `delegate_task`, such as Gemini 4 Neon, appeared in the village as unnamed villagers of their own. They now sit under the thread that delegated them, the way DeepSeek and other subagents sit under their Claude session, and carry the task title T3 Code shows, such as "L1 fix-cause: supply". T3 Code records that link only in its state database, so the Antigravity adapter reads `~/.t3/userdata/statev2.sqlite` read-only through `node:sqlite`. It follows each conversation to its T3 thread, that thread to the one that started it, and that thread to its latest Claude or Antigravity session. A delegate of a Codex thread still stands on its own.

---

## v0.65.7.1 · Nov 23, 2026 — Hotfix

- **Antigravity agents started by T3 Code join the village.** T3 Code runs each Antigravity thread, including a delegate such as Gemini 4 Neon, as `agy acp` with its own data directory, `~/.t3/userdata/providers/antigravity/<instance>/antigravity-acp/`. ClaudeVille looked only under `~/.gemini/`, so those agents never appeared, while the Claude orchestrator and its DeepSeek subagents did. That directory keeps the agy CLI's layout, so the Antigravity adapter now scans each T3 Code instance alongside `~/.gemini/antigravity-cli/`. These agents show as their own villagers, not under the session that delegated them, because T3 Code records that link only in its own database.

---

## v0.65.7 — *The Heralded Name* · Nov 23, 2026

A Claude Code session you named with `/rename` now keeps its name under its villager at every zoom. Until now a name showed only on hover, on selection, or at zoom 1.6 and above for the few most recent agents in each area, so a session you had named on purpose lost its name as soon as you zoomed out.

- **Your names stay on.** A renamed session's name stays under its villager at overview zoom, while another agent is selected or framed, and inside a busy crowd. When it would overlap another label it moves down a line instead of disappearing. It is placed before other villagers' names and does not count toward the three names each area allows.
- **Only names you chose.** Claude Code gives every session an automatic name such as `pharos-watch-f2`. ClaudeVille reads `nameSource: "user"` from `~/.claude/sessions/<pid>.json` and passes it on as `userNamed`, so only `/rename` names change; automatic names keep the zoom and crowd rule.
- **Unchanged.** An agent that needs you is still named by its NEEDS YOU plate, a body hidden behind a building or still walking in shows no name, and holding `B` (READ) still shows the work verb.

---

## v0.65.6 — *The Furled Scroll* · Nov 23, 2026

The Activity Panel's work score is gone. Its SCORE button pinned the selected agent's last 24 waterfall rows as glyphs at building forecourts, took the camera, and stamped a REPLAY · WORK SCORE badge over the village whose counts (nodes, placed, intervals, recorded and semantic positions) described the diagram rather than the work. The glyphs could not show order, so the slider only repeated what the Causal Waterfall already lists.

- **A quieter Journey.** The Journey section keeps its headline and More detail rows. The LIVE · SCORE · PLAY strip, its scrubber and its earlier-rows list are gone, and the panel no longer draws over the village or moves the camera.
- **What stays.** The Causal Waterfall and its model (`WorkWaterfallModel.js`), the `R` 60-second trail replay and the director's position samples work as before.
- **Cleanup.** `SpatialWorkScore.js`, the `work-score:*` events, the director's `workScore` snapshot field, the score's ground layer and overlay badge, its panel styles and the Camera's score-only `replay` claim are removed, so Ambient is the only exclusive camera owner. The READMEs, motion budget and QA checklist drop their score entries.

---

## v0.65.5 — *The Prism Arc* · Nov 22, 2026

Gemini 4 Neon steps out of its journeyman jacket and into the apex tier it earned in v0.65.0.1, arriving as a pair of obsidian-and-silver arch-alchemists with glowing electric-cyan discharge arcs, full Tavern and work poses, and an urgent run gait.

- **Two authored bodies for Neon (`spriteVariants`).** Both `gemini-4-neon` and `gemini-pro-orchestrator-neon` now hash deterministically across two `80×80` Pro bodies — the open-faced **Prism-Arc Sovereign** (`agent.gemini.neon`) with twin luminous cyan arcs behind a silver-lined half-cape, and the hooded, silver-masked **Lumen-Inquisitor** (`agent.gemini.neon.b`) — so swarms and multi-session teams no longer spawn a clone chorus.
- **Full ten-group action strips and urgent `run` gait.** Both bodies ship V7 feet-audited `read`, `wait`, `sit`, `strike`, `tinker`, `gaze`, `celebrate`, `drink`, and `think` poses plus an 8-direction `run` sprint cycle for urgent trips across the village.
- **Painterly palette and real night-time glow.** Neon drops its flat cobalt-and-magenta look for charcoal-obsidian cloth, polished silver filigree, and pure electric-cyan / starlight-white prisms. Reviewed material, emissive, and occluder sidecars lift idle night glow from 0.2 to 38.7 emissive pixels per cell on the Sovereign (19.6 on the Inquisitor), while `paletteSource` scopes crowd tinting to the dark coat so the silver trim and cyan arcs stay sharp.
- **Dashboard & lineup polish.** Neon's `models.json` trim/accent tokens drop magenta for silver-ice and electric cyan, its Dashboard avatar carries a new twin-arc prism emblem, and `model-lineup` now showcases both Neon bodies beside Carbon, Opus, Fable, and Sol.

---

## v0.65.4 — *The Kept Hearth* · Nov 22, 2026

An agent whose CLI is still open now stays in the village, even when you have not talked to it in a while. Until now an agent idle at the prompt walked out about three and a half minutes after its last step, although its terminal was still open and ready for your next prompt.

- **A live process keeps its agent.** On Linux, ClaudeVille checks that the agent's own process is still running. An Antigravity conversation a live agy process holds (`presence/<conversation-id>.lock`) stays whatever its turn state. A Claude Code session with a live `~/.claude/sessions/<pid>.json` entry stays whether it is busy, waiting or idle; before, only busy and waiting sessions stayed.
- **Idle agents rest in the village.** An idle agent reads Completed and winds down at the harbour quay or the Tavern until its next prompt. It leaves when its process exits or, in agy, when the process moves on to another conversation.
- **Crews stay lean.** An Antigravity swarm or subagent member holds no lock of its own, so it still stays only while its turn is open or a background task it started still runs. A finished member departs, and the village does not fill with completed workers.
- Providers with no process evidence (Codex, Gemini, Grok, Kimi, OpenCode, OMP, DeepSeek, GLM) keep the ordinary two-minute activity window and the departure grace.

---

## v0.65.3 — *The Long Vigil* · Nov 22, 2026

An Antigravity villager waiting on its own background job no longer walks out. When an agy agent ended its turn after starting a background `run_command` (for example a `gh run watch` on CI before a merge), the village read the closed turn as finished work. The villager left about three and a half minutes later, while agy was still running the watch and would wake the agent when it ended.

- **Background tasks keep a live agent present.** agy announces a background task in a `RUNNING` step and later reports its end in a system message (`Task id "…" finished` or `was canceled`). The adapter now tracks the tasks still running. While a live agy process holds the conversation's presence lock, a closed turn with a running task stays in the village and reads "Waiting on crew" (`backgroundPending` with `kinds: ['bash']`) instead of Completed, as a Claude Code session with a background shell does.
- **Bounded.** A task counts for at most 60 minutes, so a dev server or a task whose end notice never arrived cannot hold a villager forever. A conversation whose agy process has exited, or whose task has reported its end, departs as before. An agent idle at the prompt with no background work still departs on the usual schedule.

---

## v0.65.2 — *The Winter Tide* · Nov 22, 2026

A polish pass on how the World looks: deeper nights, snow on the landmarks in winter, calmer water and ground, and WebGPU and WebGL2 drawing the same frame at every size. Every change refines a layer the village already had, and most of them show at night, in rain or in winter.

- **Water and coast.**
  - Reflections under buildings, bridges and piers are calm water-tinted ribbons instead of a muddy smear. The Harbor's 14 pier pilings stand in the water on submerged footings with a foam collar.
  - The north back shores curve into sand-and-shingle coves round a rounded cape, and in winter snow they take snow like the island's beaches.
  - Open-sea swells form curved sets that calm offshore, so ultrawide screens no longer show long straight bands. Dawn mist hugs the coves and thins out to sea.
- **Night.**
  - The village sits about 12 % darker at night (island brightness at 23:00 goes from 80 to 70), so lamp pools, braziers and windows stand out. A full moon still reads brighter than a new one.
  - A villager beside a fire keeps its dark outline and costume colours instead of washing out orange, and a backlit figure takes a 1 px rim.
  - The Archive's stained glass glows brighter and the Archive gains a dark outline. An empty Tavern keeps a banked ember at night. Patrons standing at the Tavern now light it and count on its plaque as seated ones do; a villager still walking there does neither.
  - The Pharos lantern is dark by day, with no fire reflected in the bay at noon.
- **Ground.** Meadows read as calm clusters instead of checkerboard static. Plazas are warm limestone a step above the road, with recessed kerbs, contact shade at the landmark plinths and more varied paving: a street no longer keeps one tone. The World Ash and tall trees sit in root shade, and lying snow has four tones.
- **Landmarks.**
  - In winter the Windmill cone (still one sail fan), the Hourglass Belfry and the Rustic Trestle bridge wear snow, and Command's gate straps, crest and braziers stay bare.
  - The Forge and the two landmark bridges carry a 1 px dark outline, and Harbor, Watchtower, Forge and Mine timber reads as warm oak.
  - Falling snow is anchored to the world, fills an ultrawide screen to its bottom edge and keeps its density at every zoom.
- **Villagers.** Zoomed-out crowds keep their robe colours and crowns instead of collapsing into black outlines, and boots cast a firmer contact shadow. Every character now has its material, emissive and occluder channels, and GPT-6 Astra's second body takes its team trim on the armour rim rather than the face.
- **Rain and smoke.** Wet streets lose the sliding diagonal cyan stripes, which broke the motion budget; wet paving keeps its sky sheen, dry aprons and lamp reflections. Chimney smoke puffs are larger, step on the motion clock and are already rising after a Day Retold scrub.
- **Renderer parity.** Cloud shadows and grass gusts are sampled with exact integer maths and the whitecap streaks hold still on a replayed frame, so `smoke:webgpu-parity` passes 56/56 at 1920×1080, 5120×1440 and 1512×982@2, where `main` failed 4 cases. Frame time is unchanged.

---

## v0.65.1 — *The Night Watch* · Nov 21, 2026

An Antigravity villager no longer walks out while its agent works in silence. agy writes a transcript step only when the step finishes. A long think, a long command or a `swarm_wait` therefore left the village after two minutes, even though the agent was still working.

- **Presence from agy's own lock.** agy holds a lock on `presence/<conversation-id>.lock` while a conversation is open. On Linux the adapter reads the held locks from `/proc/locks`. A conversation its live process holds stays in the village while its turn is open, even past the 60-minute discovery window. A finished turn or a closed agy departs as before. On other systems the two-minute activity window still decides.
- **Swarm workers stay with a live lead.** A worker runs inside its lead's process and has no lock of its own. It stays while its lead's lock is held and its own turn is open, for up to 60 minutes after its last step. A worker that has reported and now waits in `swarm_wait`, or one its lead killed, departs as before.
- Liveness decides only who is present: the last activity time is still the last step's. agy records no interrupt, so a turn stopped with Esc reads as open until the next prompt or until agy exits.

---

## v0.65.0.2 · Nov 21, 2026 — Hotfix

- **Antigravity hook guidance corrected.** v0.65.0 said the optional forwarder `scripts/agent-hooks/antigravity-hook.cjs` keeps `PreToolUse` neutral by printing `{}`. agy's hook reference makes a `decision` required on `PreToolUse` and `Stop`, and every `PreToolUse` decision (`allow`, `deny`, `ask`, `force_ask`) changes permissions, so an answer without one is undocumented. The troubleshooting guide and the helper now say to register it only on `SessionStart`, `PostToolUse`, `PreInvocation`, and `PostInvocation`. They also say the Antigravity adapter needs no hooks: agy has no approval event, its transcript already records each step, and it runs hooks synchronously, so each one delays the agent.

---

## v0.65.0.1 · Nov 21, 2026 — Hotfix

- **Gemini 4 Neon ranks with the flagships.** v0.65.0 registered Neon, and the Neon Orchestrator, a tier below Argon. Google released Neon on Nov 18 to replace Argon, and the Artificial Analysis Intelligence Index scores it level with Carbon (Neon xhigh 61, Carbon high 60, Argon high 50). Neon now sits at the `apex` tier beside Argon, under Carbon (`mythic`), Google's strongest model. Prices, sprites and labels are unchanged.

---

## v0.65.0 — *The Alchemists' Guild* · Nov 21, 2026

Google's Antigravity CLI (`agy`) joins the village as a new provider, and Gemini's periodic-element models arrive as a guild of alchemists with their own bodies, prices and Tavern poses. Every Antigravity behaviour below was checked against real `agy` transcripts.

- **Google Antigravity (`agy`).**
  - The new adapter reads conversation transcripts under `~/.gemini/antigravity-cli/brain/<id>/.system_generated/logs/transcript.jsonl`, with best-effort discovery of `~/.gemini/antigravity/` and `~/.gemini/antigravity-ide/` (or `CLAUDEVILLE_ANTIGRAVITY_DIR`).
  - Model and effort come from each step's model slug (`gemini-4-carbon-high` is Carbon at high effort). Token counts add uncached input, cache reads and output (thinking included) without counting a token twice.
  - Sessions carry their project, the files they touch, command results with exit codes and empty output, git commits and pushes, `ask_question` waits, and a trailing `ERROR_MESSAGE` as an API error.
  - Subagents (`invoke_subagent`), workflows (`run_workflow`) and swarm workers (`swarm` `add`) join their lead's crew under their role or member name, and a swarm's title becomes the crew's team. agy marks every spawned conversation internal; those stay visible. A lead with live subagents reads "Waiting on crew" and takes its Tavern seat.
  - Orchestrator mode keeps its planner's identity (`gemini-pro-orchestrator-neon`) while executor steps report `gemini-flash-worker-agy`, so the villager no longer swaps body and price every few steps.
  - An explicit `/rename` names the villager (from `annotations/<id>.pbtxt`); auto-generated titles are ignored. `/exit` ends the session at once. `/clear`, `/model` and other slash commands never count as activity.
  - Native tools map to buildings (`run_command`, `read_file`, `search_web`, `invoke_subagent`, `swarm`, `post_message` and more). Antigravity's home is the Portal, with a glass material, an orb familiar and a glass bell tone.
  - Opt-in hooks: `scripts/agent-hooks/antigravity-hook.cjs` forwards `hooks.json` events (`SessionStart`, `PreToolUse`, `PostToolUse`, `PreInvocation`, `PostInvocation`, `Stop`) to `/api/ingest/hook`. It always prints `{}`, so it never approves a tool for you. Setup is in the troubleshooting guide.
- **The Gemini alchemists.**
  - New registry rows, all with a 1M context: Gemini 4 Carbon (two bodies), Argon, Neon and Hydrogen; Gemini 3.8 Flash (3.7 and 3.6 Flash ids resolve to it); the Carbon, Argon and Neon Orchestrators; and the Flash executor.
  - Prices take Google's standard rate rather than an introductory one, as DeepSeek's do: Carbon and Argon $4 in / $20 out per MTok (intro $2 / $10 until Nov 30), Neon $3 / $15, Hydrogen $1.50 / $7.50, 3.8 Flash $1.50 / $7.50 (intro $0.75 / $3.75 until Dec 31). An Orchestrator is priced at its planner's rate, as an upper bound. Source: Google's Gemini API pricing page, checked Nov 20, 2026.
  - Six new alchemist sprites carry the full action-strip set (read, wait, sit, drink, strike, tinker, gaze, celebrate, think), and the Gemini base sprite gains read, drink, gaze, celebrate and think. Gemini villagers now sip at the Tavern.
  - Dashboard avatars carry element insignia: a Carbon prism, Argon phials, a Neon discharge vial and a Hydrogen or Flash flask.
- **Gemini CLI sessions change look.** Existing Gemini rows now name their version ("Gemini 3.1 Pro", "Gemini 2.5 Flash") instead of a bare "Gemini" and carry a 1M context. Flash and Flash Lite rows wear the new Flash courier body. Their prices are unchanged.

## v0.64.0 — *The Grand Council* · Nov 19, 2026

The village now reads Claude Code's new REPL harness correctly and shows a fleet as a fleet. It also gains three features: a recorded day you can watch again, opt-in real local weather, and a postcard with no names on it. The work came from a council of eight agents (four Claude Fable 5.2 and four GPT-6.2 Astra) and twenty-three lanes, each reviewed by the other model family.

- **The REPL harness, read as it is written.**
  - Claude Code 2.1.328 runs its tools inside `REPL` scripts and waits in `Poll`. Its transcripts carry virtual records with zero usage. Those records no longer reset the context window or the model history, so a session keeps its real model and a non-zero context.
  - `REPL` and `Poll` are wrappers. A pending wrapper publishes `script { tool, description, since }`, and `lastTool` stays on the newest real inner tool. The villager reads "Running a script" with the model's own description, and a wrapper never chooses a building.
  - A stale meta record after an `end_turn` no longer reopens the turn.
  - Claude sessions publish `reasoningEffort`, so effort marks show on Claude villagers.
  - After a resume, the provider's total is an anchor and later usage is added as an estimate (`cost.source = mixed`). The Mine marks a mixed cost with a half-filled stamp. One-hour cache writes are priced at twice the input rate.
- **Claude Code's session registry.**
  - The Claude adapter reads the status fields of `~/.claude/sessions/<pid>.json`, checked against the process id and start time. A waiting session gets its wait reason without hooks, a busy one stays listed through a long script, and a dead process ends the session. `signalSource = registry` marks these.
  - Codex, GLM and DeepSeek jobs started through their MCP servers are children of the session that launched them (`subagentKind = mcp`, `parentSessionId`). Codex jobs take their label as their name.
- **A fleet reads as a fleet.**
  - A lead waiting on its crew takes a Tavern seat after 60 seconds and reads "Waiting on crew". It stays in the working family and never raises attention.
  - In the sidebar a crew nests under its lead on an indented rail. A crew past 8 rows folds behind an "N crew" toggle; members waiting on you or errored stay outside the fold.
  - In the World every squad member carries its leader's ground notch, and cords are admitted per squad, so a squad past seven still reads.
  - Teammates wear their Claude Code harness colour on the sidebar rail and, where a body has a trim channel, on its sash.
  - Fable and Astra each have a second body, picked per agent by id, so a same-model fleet stops reading as clones. The Mythos effort crest now centres on the hood.
  - A new simulator scenario, `council-fleet`, shows a lead with a crew of 20.
- **The Day Retold.**
  - The Chronicle's day book offers WATCH THIS DAY for a day with recorded trail samples. It opens `?retold=YYYY-MM-DD` in a separate window, which plays that local day from midnight to midnight in 90 seconds. The window's chip reads RETOLD, so it cannot pass for live.
  - Adding `&timelapse=1` to a simulator URL sweeps the demo day from dawn to night in 60 seconds.
  - A second Chronicle tab, the Hall of Lives, lists every remembered lineage by last seen, with no stats or ranks.
  - With no providers found, both empty cards offer VISIT A SIMULATED VILLAGE, and the SIMULATED and RETOLD chips offer RETURN TO YOUR VILLAGE.
- **Real sky (opt-in).**
  - Settings → Village weather → Real sky adapts the hourly Open-Meteo forecast for your timezone's city. Modeled weather stays the default.
  - While a live tab has it on, the server asks at most once an hour and sends only the city's coarse coordinates. The clock tooltip names the source and its age. A forecast older than three hours gives way to modeled weather.
  - Under Real sky the forecast decides snow or rain in any month. Modeled weather keeps the December to February rule.
  - The keyless Open-Meteo endpoint is for non-commercial use (CC BY 4.0, credited in the clock tooltip and the docs).
- **Postcards.**
  - `P` in the World saves `claudeville-YYYY-MM-DD-HHMM.png`: the current view above a caption band with the village date, clock, phase and villager count.
  - No name, speech, plaque, harbor or repo label, model word or chrome reaches a postcard. Two locks hold that: the postcard frame skips every label tier and text site, and a text guard drops every text call while it draws. Text-free attention beacons stay.
  - A unit test lists every text site in the World and fails on a new one that is not classified.
- **The village's own hover plate.** World hover text leaves the OS tooltip for a walnut plate in the canvas stack: two lines at most, no transition. A villager shows name, building, tool and age, never its speech.
- **Thought bubbles.** An overlong thought is cut at a word boundary, and its plate fits the words it shows instead of keeping the empty cells of the split word.
- **Light and weather.**
  - The sun lifts the land it reaches (look `sd3`, 0.5): a texel the sundial calls lit takes one stepped gain before the grade. Bodies, cast shade, water and attention marks are never lifted, and the lift is held under a ceiling so snow keeps its value.
  - Falling snow wears its own pearl grade instead of rain's dark multiply (look `ey4`). A winter storm stays a storm.
  - In winter the water no longer takes rain rings and wet sheen under snow, and reflected lamp and window accents break with their mirror instead of going dark at once.
  - Snow lies under the open Task board, the night's frost rises by quarters from 22:00, and contact shadows start at the painted plinth of Command, the Tavern and the Forge.
  - Oak and iron read as materials on Command and the Tavern, on every renderer. Slate catches the low sun as a short static glint, decided by one sun verdict on Canvas and both GPU paths.
  - Wet sand shades as land beside moving foam.
  - Lit panes hold their light through a camera glide.
  - Weather joins across midnight (56 of 365 midnights used to change precipitation by more than 0.5 in a millisecond). Falling rain survives a renderer switch.
- **Models and money.**
  - Claude Opus 5.5 ($4 in / $20 out per MTok), Sonnet 5.5 ($2 / $10) and Haiku 5.5 ($0.10 / $0.50) have their own registry rows with a 1M context. Opus 4.5 pricing and the Sonnet 4.6 context window are corrected. Source: Anthropic's pricing page, checked Nov 19, 2026.
  - The Belfry and the Dashboard show the highest active Claude limit, and the last change in the Codex credit balance.
  - A past day in the Chronicle shows that date's recorded tokens, cost and largest project, in the Markdown and CSV exports too.
- **Dashboard.** The header clock keeps time on its own, a new write collision reorders rows at once, and branch and worktree labels refresh in place.
- **Performance.**
  - Villager and world atlases pack tighter (about 48 MiB less across CPU and GPU backings), and a roster change patches only the changed cells.
  - The sundial shade field is released two seconds after World rendering stops (24.75 MiB on the GPU paths).
  - WebGL2 skips repeated batch-flag uniform writes (621 to 136 on a frozen frame, identical pixels).
  - The far-sea hash runs at full integer precision, so the GPU matches its CPU twin.
- **Gates.**
  - `smoke:v3-truth` no longer takes a frame with a shade or terrain bake in flight as its settled baseline.
  - The `world:golden-hours` curve and the `sprites:visual-diff` building baselines are recalibrated; both had drifted before this release.

Validation: `gate:release`, `verify:render`, `smoke:postcard`, `smoke:sun-lift`, `world:golden-hours` and `sprites:visual-diff` pass, with `validate:full` also run on Node 22 and 24. `smoke:v3-truth` passes its truth and reduced-motion arms on WebGPU, WebGL2 and Canvas. `smoke:webgpu-parity` passes 52 of 56 cases; the four failing sea cases also fail on v0.63.2. Not verified: the WebGPU full-motion arm of `smoke:v3-truth` (headless Chrome captures that canvas blank, as on v0.63.2), and `scripts/smoke/emission-flight.mjs` does not yet run on hardware GL.

---

## v0.63.2 — *The Twin Heralds* · Nov 17, 2026

OpenAI released GPT-6.2 Astra and GPT-6.2 Sol on Nov 17. Neither ID matched a registry row, so every 6.2 agent walked in as the generic Codex battle-engineer, labelled `Codex` and priced at the default OpenAI rate. Both now arrive under their own names and in their own armor.

- **Astra and Sol, 6.2.**
  - `gpt-6.2-astra` wears the silver and violet star-knight armor with the halberd, labelled `6.2 Astra`. It keeps Astra's effort rings and crests from `low` to `ultra`.
  - `gpt-6.2-sol` wears the sun-warlord armor with the dawnblade, labelled `6.2 Sol`, with the celestial effort ladder.
  - Bare, `openai/`-qualified and `openai-codex/`-qualified IDs all resolve. Both reuse existing bodies, so no PNG changed.
- **Honest prices and context.**
  - GPT-6.2 Astra costs $8 in and $40 out per MTok, with $0.40 cache reads and $10 cache writes. GPT-6.2 Sol costs $2 in and $10 out, with $0.10 cache reads and $2.50 cache writes. Both carry a 1,050,000-token context.
  - Both used to fall through to the default OpenAI row ($1.25 / $10, a 258,400-token context), so Astra sessions showed cost far too low and both showed the wrong context window.
  - The source is OpenAI's model pages, checked Nov 17, 2026. The registry revision is 2026-11-17. The static estimate does not apply the >272K-input long-context multipliers.

Validation: `gate:release`, `models:check` and `test:unit` pass. `models:resolve` maps the bare, `openai/` and `openai-codex/` forms of both IDs to their rows, with matching server and browser pricing, context, label and sprite.

---

## v0.63.1 — *The Hooded Oracle* · Nov 15, 2026

Claude Mythos walks the village as itself. Until now the registry folded every Mythos model into Fable on purpose, so a Mythos session wore Fable's body, carried Fable's name, and was priced as Fable 5. Neither 5.2 model had rates of its own.

- **Mythos, not Fable.**
  - `claude-mythos-5-2`, `claude-mythos-5-1` and `claude-mythos-5` resolve to a Claude Mythos identity: the "Mythos" label, the mythic tier, an ember colour (`#ffb8a0`) and the mythic star on the dashboard badge.
  - The Fable rows no longer match Mythos strings.
  - A later Mythos 5.x string falls back to the Mythos 5 row and keeps the Mythos body.
- **The hooded oracle.**
  - `agent.claude.mythos` is a hooded oracle in obsidian and ember robes with bronze rune trim. It holds a carved stone rune tablet and a bronze staff crowned by an ouroboros ring.
  - It walks and idles in all eight directions, from a PixelLab pro-mode rig at 76 px.
  - Its action strip carries every group Fable has: read, wait, sit, strike, tinker, gaze, celebrate, drink and think. When it reads, it raises the rune tablet rather than a book.
  - Every authored facing passes the feet audit. Two think facings first let go of the staff; they were generated again with the grip held.
  - The tablet is plain stone, so no glow is authored. `assetVersion` moves to `2026-11-15-mythos-oracle`.
  - The `model-lineup` sprite review scenario shows Mythos.
- **5.2 pricing.**
  - Claude Fable 5.2 and Claude Mythos 5.2 cost $8 in and $40 out per MTok, with $0.20 cache reads, $10 cache writes and a 1M-token context.
  - Both strings used to fall through to the Fable 5 row ($10 / $50, $1 cache reads), so their sessions showed cost about 25% too high and their cache reads five times too high.
  - Mythos 5.1 keeps Fable 5.1's rates and Mythos 5 keeps Fable 5's.
  - The source is the Claude API model table cached on Nov 3, 2026. The registry revision is 2026-11-15.

Validation: `gate:release`, `verify:render`, `smoke:webgpu-parity` and `smoke:v3-truth` pass, and so do the sprite audit, the manifest validator and the feet audit for the new body. A live Mythos session shows its own name and body.

---

## v0.63.0 — *The Sundial's Shadow* · Nov 14, 2026

The village's light and weather now land on the village itself. Shadows take the shape of what casts them and turn with the real sun. The sea carries the sky. Fog lies low and the town rises out of it. Night lights the people as well as the walls. Rain and frost can be read on the ground. Every look has one strength from 0 to 1 in `LookStrengths.js`, and 0 turns it off.

- **Sundial shadows.**
  - Buildings, trees, props and villagers throw shade in their own shape. It falls on the ground and on every wall, roof, prop and villager it reaches, and it follows the real sun through the day and the season: short at a July noon, long on a November afternoon.
  - The shade comes from one world-locked field, rebuilt in idle slices each time the sun has moved a step, about every five minutes in daylight. Where it draws, the old stepped sun trails are retired.
  - A low sun's shade stops at 2.25 times its caster's height.
  - A villager who needs you is never dimmed by shade, and neither is the candle beside them.
- **A sea that carries the sky.**
  - Broad cloud shade drifts over the water, and sunlit water lifts one step.
  - Lit swell and whitecaps take the sky's hue.
  - The wind sets the sea state, from a glassy calm under fog to streaked whitecaps in a fresh wind.
- **Low mist.**
  - Fog is now a low mist. The ground and the water sink into it, and roofs and towers stand clear. On the GPU backends it replaces the fog banks and the screen-height veil.
  - Lit lamps glow in it, each with a small dithered halo.
  - After dawn it burns off land first as the sun climbs.
- **A night that lights its people.**
  - The Forge, the Tavern, the Task board and the Lighthouse take their own fire's light on a stepped palette ramp.
  - A villager near a lamp takes a warm rim on the lamp side and a firmer lit side.
  - A lamp throws the villager's own silhouette, where it used to throw a stepped trail.
  - Villagers abroad after the lamps are lit carry a lantern. The twelve nearest the view centre also throw a pool of light.
  - The NEEDS YOU bell and candle stay the brightest marks on screen. No new light outshines them.
- **Weather on the ground.**
  - Rain falls in the world. Its streaks and splashes pass behind roofs and in front of walls instead of lying over the picture.
  - Wet ground darkens one step and takes a sheen of the sky. The ground under the eaves stays dry, and a street dries sun side first.
  - Puddles and wet paving mirror the lamps beside them.
  - Frost lies in solid patches.
- **The weather itself.**
  - **Rain at night.** Between 21:00 and 07:00 the night's extra fog swallowed every rain and storm. That fog now comes out of the overcast band, so rain and storms keep their daytime share at night.
  - **Faster wetting.** The ground's wetness fills over 10 minutes of rain instead of 30, so the wet look and the puddles arrive sooner. Wet ground covers 11.6% of daytime hours instead of 10.0%, and 16.6% of night hours instead of 14.0%.
  - **Faster thaw.** Snow melts in the winter sun at 0.10 of a full cover per hour instead of 0.06. Night rain brings more snowfall, and this keeps snow on about three winter hours in four (74%), where the old rate would have left it on nine in ten. v0.62.1 had 70%.
- **Fixed: the waiting candle on the GPU backends.** After two different villagers had waited, the candle beside a waiting villager could stop drawing. Extra marks such as a candle, a tankard or a seat stone keep their slot in the villager atlas, and the atlas grid was sized for the marks present, so a late slot fell outside it. The grid now holds every assigned slot. v0.62.1 has the fault too.
- **Backends and quality levels.**
  - WebGPU and WebGL2 draw every look alike. The parity smoke gains four scenes (a windy sea, rain at noon, a wet night, a foggy night) and passes all 54 cases.
  - Canvas 2D, which the mobile profile uses, is a declared lower tier. It draws the ground shade, the frost patches and whole-step sea light. It has no firelight on villagers, no mist or halos and no in-world rain.
  - At the MINIMAL quality level the old shadow stamps and the old fog return.
  - The terrain cache key moves to `cv0.62-terrain-8`, so each browser rebakes the ground once.
- **What it costs.** Measured on an Apple M5 Pro against v0.62.1, in alternating runs.
  - **Main thread.** At 1920×1200 a frame takes 0.2 to 0.4 ms more on both GPU backends, out of 5 to 6 ms.
  - **Memory.** The JS heap is unchanged. The shade field and the occluder textures it reads hold 23 MB more in typed arrays and 31 to 38 MB more in GPU textures. Twelve forced shade rebuilds grew nothing, and none cost a frame over 16.7 ms.
  - **GPU at 5120×1440.** The heaviest scene, a rainy night at zoom 2, takes 15.0 ms on WebGPU instead of 13.3, and 17.5 ms on WebGL2 instead of 12.8. On WebGL2 that misses 60 fps while the operator interacts. The 30 fps idle pace holds on both.
- **Known limits.**
  - The firelight ramp covers four landmarks. The Harbor, the Mine, the Portal and the Archive keep their old night.
  - On a clear frosty dawn at 5120×1440 the mist flattens the sea into one pale plane.
  - The new `EFFECT_BUDGET` rows are estimates. None has a measured receipt yet.
- **Tooling.**
  - `smoke:webgpu-parity` and `world:golden-hours` take `--look=id:value,...` to run with a look overridden.
  - Fifteen new unit test files pin the looks, their defaults and their GLSL and WGSL twins.

Validation: `validate:full`, `verify:render`, `world:validate-terrain` and `world:validate-buildings` pass. On an Apple M5 Pro, `smoke:webgpu-parity` passes all 54 cases with its device-loss and context-loss checks, and `smoke:v3-truth` passes all 225 checks. `world:golden-hours` fails the same nine entries v0.62.1 fails on this machine and no new one, so its curve is not recalibrated. Every look was reviewed adversarially, and the whole set once more with everything on.

---

## v0.62.1 — *The Surveyor's Mark* · Nov 09, 2026

The bridges and the farm stay on the map. On a busy Chrome, rebaking the ground partway through a session could drop every sprite drawn into it: both bridges, the farm, the building foundations and the other ground props. The ground and water stayed, and the bridges' front rails, drawn separately, hung over the river alone. That broken ground was then saved and came back on reload.

- **The coast pass settles its write.** The coast pass reads the whole coast region back, paints the shore and writes it in again. When that read was the first since the ground was drawn, Chrome 156 could silently drop every later draw until the next read. One one-texel read straight after the write prevents it. On the RTX 5070 Ti, with the fault live, the old code lost the bridges and the farm in all six test bakes and the fixed code kept them in all three.
- **Every bake is checked.** After each bake, ClaudeVille reads back one texel of each landmark bridge and each baked district prop, the farm's included: 63 in all, read in about 2 ms. A good bake matches 54 of them; a bake that lost its sprites matches none.
  - A bake that matches fewer than half is still shown but is never stored, and the ground rebakes 30 seconds later. The console says so.
- **Old bakes are retired.** The terrain cache key moves to `cv0.62-terrain-6`, so each browser rebakes the ground once, and a broken bake stored before this release is never shown again.

---

## v0.62.0 — *The Tempered Steel* · Nov 06, 2026

A whole-village technical review, carried through. The World draws with less work on the WebGL2 path this machine runs. The server reads each large transcript once. The Harbor and the villagers tell the truth in more cases. The GLM and DeepSeek readers stop trusting their state folders. And the safety net that was quietly red works again.

- **Lighter frames.**
  - Measured on the RTX 5070 Ti with WebGL2 at 2508×1398, 24 agents: the main thread spends 4.5 ms per frame instead of 5.8, and the renderer process uses about 29% less CPU (0.20 cores instead of 0.29). An empty village at night costs 16% less.
  - Live frames are now submitted directly. Before, each one recorded about 3,270 GL commands and compared them against the previous frame, but frame reuse can never match while the clock moves. Reduced-motion and frozen-time frames still reuse.
  - About 400 redundant texture binds per frame are gone (from about 645 to about 254).
  - The Lighthouse beam computes its sweep once per 140 ms step, not every night frame.
  - Re-baked villager sheets reuse their measured cells instead of re-scanning them.
  - Building labels stop reading the window width from the page layout on every frame.
- **The server reads less.**
  - **Large transcripts.** A transcript over 8 MiB that grows while it is being read now keeps the finished read and takes only the new lines. Before, it started again from the first byte. In a 12-transcript test, the server read 101 MB instead of about 250 MB. A rotated, truncated or rewritten file is still read again from the start.
  - **Ended sessions.** Sessions that ended leave the tail cache ten minutes after they go quiet. They no longer hold it at its limit, which pushed new large sessions into full re-reads.
  - **Reconnects.** A browser that asks for a full refresh within 5 s of the last one gets the current snapshot instead of a new scan.
  - **`/api/perf`.** It adds `eventLoop.processUtilization`, which stays honest while a CPU profiler is attached.
- **The Harbor counts only what landed.**
  - These no longer count as landed: `gh pr merge --auto`, which only enables auto-merge, and `gh release create --draft`. Neither sends out a cutter or plants a merge stone.
  - These do count:
    - a merge whose output says it merged at once;
    - `--disable-auto`, as a cancellation;
    - `gh release edit --draft=false`, as a publication.
  - Commands that Codex and OpenCode log as argument lists are now read. Arguments that only contain text never count as commands.
  - The fleet card keeps a rejected push, with its reason, visible while a retry is still pending.
  - Fetch hulls from several sessions each take their own mooring, so they no longer stack on four anchors.
  - Departures pass east of the sea stacks instead of through them.
- **Villagers stand where their work is.**
  - **ERRORED after a fix.** A session no longer shows ERRORED for a minute after it has fixed its own failed git command.
  - **Waiting versus working.** A `sleep` alongside real work no longer sends the villager to the Lighthouse. So `pytest && sleep 2 && pytest` stays at the Task board, and `sleep 1 && git push` stays at the Harbor. Commands that only wait still keep the watch there.
  - **MCP tools.** They find a building from their verb: read and search go to the Archive; edit, write and generate go to the Forge.
  - **Test runners.** `cargo`, `go`, `make` and `rake` test runs count as tests.
  - **Messages.** When several sessions message one agent, they no longer crowd it in one-sided chats.
  - **Scenic stops.** Three that stood in the water now sit on the shore.
- **GLM and DeepSeek readers.**
  - **GLM transcripts.** They are checked on every read, and only real files at their expected paths are read. A rejected read clears every cache it could have filled. A long-running GLM villager no longer disappears once the job log has rolled past its start.
  - **GLM history.** Expired jobs are skipped before any file is opened.
  - **DeepSeek state files.** They are read only as regular files, never through a link, and through a size cap.
  - **Every adapter.** All of them now open files without blocking, so a stray pipe can never hang a scan.
- **Bounded memories.**
  - Chronicle biographies are pruned after 180 days.
  - Generated villager names are capped at 512. Names in use and recently seen names are always kept.
  - `__claudeVillePerf.memoryTrend()` keeps a ten-minute heap trend.
- **The safety net works again.**
  - **V3 environment-truth smoke.** It had failed on every run since v0.51.0 because of two wildlife clock stamps; it passes again. Its reduced-motion check now waits until the frame has held still for as long as the check itself.
  - **`validate:full`.** It now runs eight fast smokes that were not part of any gate. OMP watches files the way the other providers do.
  - **`smoke:webgpu-parity`.** It reports n/a, not a failure, on machines without WebGPU.
  - **`gate:release`.** It runs everything CI runs.
  - **The unit suite** passes when its temp folder sits inside a git checkout.
  - **The harbor water map** is now checked against the live scenery.
  - **The audio transport gate.** It now judges p99.5 together with a 10 ms ceiling, so host noise passes and a real stall still fails.
  - **The hook latency test.** It is measured against plain Node start-up, so machine load no longer fails it.
  - **A new opt-in smoke, `smoke:endurance-churn`.** It churns sessions for several minutes and fails if memory, canvases or GPU objects keep growing.
- **Docs.**
  - **The README showcase** counts nine providers: Cove (DeepSeek) and Alder (GLM) join it. The marketing captures still show the old 31-agent village.
  - **The Lighthouse beam** is no longer listed as drawn only on Canvas.
  - **Runtime tuning variables** are documented in a new table.
  - **Status** has a single derivation, documented in `claudeville/CLAUDE.md`.
  - **New visual systems** must ship a shader parity test.

Validation: `validate:full`, `test:integration`, `verify:server` and `verify:render` pass. On this machine's RTX 5070 Ti, `smoke:v3-truth` passes all 40 checks on WebGL2. `smoke:webgpu-parity` passes its 1920×1080 and DPR 2 cases; the 5120×1440 composite still differs as it did in v0.61.4. `smoke:endurance-churn` passes an 8-minute run. Every change was reviewed adversarially before merging.

---

## v0.61.4 — *The Cloistered Hands* · Nov 05, 2026

GLM agents launched through the glm-cc-mcp server now walk the village. Each runs Claude Code in its own sealed cell, with a private config folder, so its transcript never reached `~/.claude` and ClaudeVille never saw it.

- **GLM MCP agents.**
  - Each GLM thread is one villager, named after its job label; a `continue` is the same villager's next turn.
  - They wear the GLM and GLM Flash bodies in z.AI's colours, and the Archive is their home.
  - Status comes from the server's own records: done when a job ends, ERRORED when it fails or times out, and unknown when its server died. While a job runs, its transcript shows whether it is working or running a tool.
  - Their tools, command results, files, todos, commits and speech are read as for any Claude Code session, and the Activity Panel lists their tool calls and messages.
  - Cost is estimated at z.AI's rates. Claude Code's own figure priced GLM as an unknown model, so it is ignored.
  - ClaudeVille reads `~/.local/state/glm-cc-mcp/`, or `GLM_CC_STATE_DIR` when it is set.
- **Tokens counted once.** Claude Code writes each answer as one transcript record per part (thinking, text, each tool call), and every record repeats the answer's token usage. ClaudeVille added up every copy, so Claude sessions showed about twice their real tokens and cost, and GLM sessions up to ten times. Each answer now counts once, and GLM totals match the glm-cc-mcp server's own. Today's spend keeps what it already counted and grows at the true rate from here.

Validation: `validate:quick`, `verify:server` and `verify:architecture` pass, and the live server shows the running GLM agents. `verify:render` timed out waiting for the world canvas under heavy machine load, as an unchanged checkout of v0.61.3 did under the same load.

---

## v0.61.3 — *The Northern Croft* · Nov 05, 2026

The wayside chapel is withdrawn, the Hourglass Belfry takes its lawn by the Archive, and the farm leaves the town for the north shore.

- **The chapel withdrawn.** The wayside chapel is removed, with its night lantern and its sprite.
- **The Belfry by the Archive.** The Hourglass Belfry, which shows your Claude and Codex limits, now stands on the Archive's north lawn, where the chapel stood.
  - It rises clear above the Archive, and hovering it still shows both windows.
  - An oak and a pine partly hide its base, as they hid the chapel's, but not its glasses.
- **The farm on the north shore.**
  - The farm leaves its lawn behind the Archive for the north shore, between the west wood and the windmill, facing the lagoon. Its layout is unchanged, and the laundry line goes with it.
  - The cow, sheep and goat graze its paddock, and the hen pecks by the beehives. In the rain, the cow now stands tail to the wind whichever way it blows; by the old paddock it could only face east, clear of Command's west tower.
  - The wood is thinned where the farm stands, and a few pines still frame it.
  - A fern on the north shore moves a few tiles west, off the sheep's legs.
  - The lawn behind the Archive is now open grass.
- **Tooling.** The chapel's recipe leaves `scripts/sprites/finish-isle-landmarks.mjs`, and `harmonize-roofs.mjs` and `outline-landmarks.mjs` no longer target it. Each browser rebakes the ground once, since the scenery changed.

Validation: `validate:full`, `sprites:audit-refresh` and `verify:render` pass, and a capture of the live village shows the new layout.

---

## v0.61.2 — *The Keeper's Road* · Nov 05, 2026

One street stone runs through the whole village, and the Lighthouse finally has keepers: agents that wait or watch CI keep watch there.

- **One street stone.**
  - Every lane is paved in the same stone, including the production row past the Task board, the door spurs and the gate approach. Earth is left only in the Task board's and the Forge's work yards.
  - A street keeps one tone along its whole length. Paving takes only a trace of the grass's darkening under the woods and at most one step of shadow beside walls, so the road by the Mine and the lanes by the Lighthouse stop turning dark grey.
  - The gravel yards of the Mine, the Lighthouse and the Harbor match the streets, and the flagstone yards of the Archive, the Tavern and the Portal sit at the same value. The Command plaza is one step lighter than the streets instead of a glaring field at dusk.
  - No tree, bush or prop moves.
- **The Lighthouse keeps the watch.**
  - An agent that waits on something walks to the Lighthouse. That covers `Monitor`, a `sleep`, an `until` or `while` poll, `timeout N tail -f`, a followed log, Codex's `sleep` and Claude Code's `ScheduleWakeup`.
  - Watching CI (`gh run watch|view|list`, `gh pr checks`) moves there from the Harbor. The Harbor keeps commits, pushes, PRs and releases.
  - On the last week of real sessions, the Lighthouse would have held about 7% of agent time instead of 0.8%, with someone there about a fifth of the time.
  - Its visitors read as "watching" in the inspector, and a watch adds no workshop percussion.
- **Tooling.** The terrain cache key moves to `cv0.61-terrain-5`, so each browser rebakes the ground once.

Validation: `validate:full` and `verify:render` pass. The generated scenery (trees, boulders, bushes, tufts, flowers, features and props) is unchanged, and the baked ground matches the picked option C surface for surface.

---

## v0.61.1 — *The Bridgewright* · Nov 04, 2026

Villagers walk on the south bridge's planks and pass in two clean files, its candles burn at night, and the west crossing becomes a miner's trestle.

- **The south bridge.**
  - Villagers stand on the painted planks, with the near rail crossing their legs. They no longer walk in front of the rail, below the deck. New north steps end the drop at the north landing.
  - Each direction keeps its own side of the deck and landings, so villagers no longer pass through each other. With 100 agents, overlapping passes fall from about 10 per run to none, with slightly fewer stalls and the same traffic.
  - No chat or stop-and-look starts on a bridge deck or landing.
  - Its four candles burn at night and lay small steady pools on the deck.
  - A villager on the deck mirrors in the water below, not on the planks.
- **The Miner's trestle.** By the Token Mine, one timber trestle replaces the four dark plank tiles.
  - It has square posts and rails on both sides, iron straps, braced bents in the river, and an iron lantern on each end post, lit at night.
  - Its deck rises onto both banks, and its near rail hides walkers' legs as the south bridge's does.
  - Its oak sits a step below the south bridge's, so the civic bridge stays the brightest.
- **The pond plank.** The plank under the branch lanterns turns from its old dark plum to the village's timber, and the back rail that peeked out behind the south bridge is gone. The lanterns are unchanged.
- **Fixes.** Crowding is counted on the tile a villager actually stands on. The south bridge's congestion was going to the unwalkable tile beside it.
- **Tooling.**
  - Bridge hints can set their own lift profile (`deckProfile`), near-rail band, lane offset (`laneOffsetPx`), tree exclusion and under-deck shadow.
  - A bridge sprite can declare its night lights in the manifest (`lights: [{ at, height }]`).
  - `scripts/sprites/retone-props.mjs` re-derives the pond plank from its plum original.

Validation: `validate:full`, `world:golden-hours` (WebGPU, WebGL2 and Canvas) and `verify:render` pass. `smoke:webgpu-parity` fails the same 11 WebGPU-only cases of 36 as v0.61.0. `sprites:visual-diff` fails the same 14 stale building views as v0.61.0, with identical pixel counts.

---

## v0.61.0 — *The Turning Year* · Nov 03, 2026

The village keeps your real day and season, the sea carries the sky's light, and one wind moves the whole island.

- **The real day.**
  - The sun rises and sets on your timezone's real hours, DST included, and the lamps catch as your real dusk falls.
    - For Europe/Belgrade on 3 November, the sun sets at 16:24 instead of 19:46.
    - Nothing jumps 55 minutes overnight on 1 September or 1 December.
    - No location access: the city comes from your timezone.
  - The moon keeps its hours. It rises and sets with its phase, and its light changes smoothly through the night.
  - Golden-hours checks are pinned by grade key instead of by clock hour.
- **The turning woods.**
  - The woods turn and fall week by week. Birches and poplars go first and oaks last, and young oaks keep a few russet leaves into December. Spring runs it back, and the litter deepens as the crowns empty.
  - Clear mornings from November to February start white with frost. It melts from the sunny side as the sun climbs and lingers in the shade of walls.
  - Leaves, petals and snow lean with the wind, and leaves that land on the river float downstream.
  - In lying snow, a villager that has stood still a long while gathers a thin white line on its hat and shoulders (zoom 2 and closer).
- **The sea carries the sky.** At the default framing the sky is off-frame, so the sea is where its light shows.
  - The sun's road narrows and fades as the sun sets. It no longer turns into a white noon sparkle after sunset, and fog veils it.
  - Every moonlit night lays a moon road on the sea: faint under a crescent, bright under a full moon.
  - The golden-hour sea turns violet-blue under the amber island. Overcast reads pearl, with a pewter sea.
  - Dawn fog lies on the water and thins over land, and the thin overcast mist no longer blots the open sea.
  - Rare skies come down to the far sea: an after-rain bow about five times a year, and an aurora sheen about seven nights a year.
  - On calm, moonless summer nights the breaking surf glows faintly along the beach.
- **One wind.**
  - The lake lies glassy on still days. In a breeze, dark ruffled patches slide downwind across it and break its reflections.
  - The surf peels along the shore from the south point instead of the whole coast pulsing together, and lagoon banks lap at half reach.
  - Reeds bow as a gust crosses, gulls and herons face into a gale, and livestock turn tail to the rain.
- **Landmarks and framing.**
  - AMBIENT opens on the whole island before it moves in on the busiest group.
  - No automatic shot crops the Belfry's glasses, the windmill or the chapel.
  - The Belfry and the windmill take the buildings' ink outline and slate roofs, and the windmill's sails turn in eight frames.
  - The Portal rests dim until an agent uses web tools.
  - The Belfry's sand runs while that account is spending.
  - The wayside chapel is redrawn in the Tavern family at the same footprint: a small bronze bell in an open stone cote, even slate courses, and no chimney.
- **Villagers.**
  - Thoughts sit on pixel-cut plates in the building plaques' family, and reasoning trails thought puffs.
  - Speaker tags tell a fleet apart: names that share a prefix read `01L`, `02I`, `03C` and `04F` instead of `LAN`.
  - A departing villager leaves through a violet column that mirrors its arrival, and the column's sigil carries the light that follows.
  - A mend rings: one resolving step on the commit mallet in the Town band, and a caption in Signals.
- **Tooling.**
  - `LookStrengths.js` holds one strength per new look. 0 is the previous frame exactly.
  - `scripts/sprites/outline-landmarks.mjs` checks the isle landmarks' ink line in `world:validate-buildings`.

Validation: `validate:full`, `world:golden-hours` (WebGPU, WebGL2 and Canvas), `verify:render` and the `smoke:v3-truth` static and motion arms pass. `smoke:webgpu-parity` fails the same 11 WebGPU-only cases of 36 as v0.60.3. The v3 truth arm's 14 wildlife-timer drifts and `audio:probe`'s real-time `transport` budget fail on v0.60.3 as well.

---

## v0.60.3 — *The Unveiled Glass* · Oct 29, 2026

The belfry's Codex glass no longer hides under its cloth because your newest Codex session never got past its first prompt.

- **The Codex glass finds its last reading.**
  - On startup, ClaudeVille takes your Codex quota from the newest session. A session opened and closed before its first turn carries no reading, so the glass stayed covered even with most of the week's quota spent.
  - It now looks back through up to eight recent sessions and shows the newest reading it finds.

---

## v0.60.2 — *The Squire's Question* · Oct 29, 2026

NEEDS YOU now means you. A question from a subagent, or from a Codex run another agent launched, is for the agent that launched it, and no longer rings your bell.

- **Questions find their rightful hearer.**
  - Codex runs started headless have no one on the other end: `codex exec` (how MCP servers launch Codex) and `codex mcp-server`. A question they ask mid-run no longer raises NEEDS YOU, and the villager keeps reading as Working.
  - The same holds for any subagent's question or plan review: its parent answers it, not you.
  - Permission prompts still need you, whichever agent raised them: your CLI shows them to you.

---

## v0.60.1 — *The Unseen Guild* · Oct 28, 2026

DeepSeek agents launched through the deepseek-cc-mcp server now walk the village. They ran inside that server's own process and never reached a CLI session store, so ClaudeVille never saw them.

- **DeepSeek MCP agents.**
  - Each DeepSeek thread is one villager, named after its job label; a `continue` is the same villager's next turn.
  - Status comes from the server's own records: working, running a tool, done, or ERRORED when a job fails or times out. A job whose server died no longer reads as working.
  - Villagers wear the DeepSeek Flash body for their effort and carry their tokens and the server's own cost, which halves off-peak.
  - Their reasoning speaks as thinking, and the Activity Panel lists their tool calls, missions and final reports.
  - ClaudeVille reads `~/.local/state/deepseek-cc-mcp/`, or `DEEPSEEK_CC_STATE_DIR` when it is set.

---

## v0.60.0 — *The Counted Sands* · Oct 28, 2026

Your account quota leaves the top bar and stands in the village: an hourglass belfry on the north shore shows what is left of your Claude and Codex limits.

- **The Hourglass Belfry.**
  - It stands on the north shore, where the ruined tower stood. Its two glasses are your two accounts: Claude in amber on the left, Codex in blue on the right.
  - The sand left in each glass is the quota left in that account's window, in five steps. For Claude, that is the fuller of the 5-hour and 7-day windows.
  - A glass with no reading is covered with a cloth, never shown as a false 0 % or 100 %. Codex at its limit shows a spent glass tied with a lavender cord.
  - When a window resets, its glass flashes once and refills step by step. Reduced motion swaps it at once.
  - Hover the belfry for both windows, their reset countdowns, Codex credits and how old the Codex reading is.
- **A lighter top bar.**
  - The Claude quota and CODEX LIMIT units leave the top bar, in the World and on the Dashboard. Tokens seen today and the spend map stay, and the Dashboard keeps its Codex quota card.
  - The Mine drops its 5-hour reserve gauge.

---

## v0.59.0 — *The Honest Lantern* · Oct 28, 2026

The village tells the truth about what your agents are doing, runs on a fraction of the CPU, and the square beside Command has room to breathe.

- **Status you can trust.**
  - Current Claude Code transcripts carry `api-request` records that ClaudeVille read as conversation turns, so a third of finished Claude turns never showed COMPLETED. They are skipped now: in a 7-day replay of real sessions, finished turns show correctly 92.7 % of the time (49 % before), and none is lost.
  - A lead whose background agents or shells are still running reads "Waiting on crew" and takes a Tavern seat after 60 s, instead of "done, your move".
  - Codex commands keep their script; 60 % of Codex snapshots showed a bare "Bash".
  - A Codex question asked while the model keeps working reads as needing you.
  - After a server restart, a busy Codex turn no longer reads as done.
  - Nested subagents hang under their real parent. A Claude API error reads ERRORED and is never spoken as the model's words. A Gemini, Grok or Kimi question still needs you after two minutes.
- **A quieter lantern.**
  - The World renders at most 60 fps; it drew every display refresh, 240 a second on a 240 Hz panel. When only ambient motion is on screen it renders at 30, while walkers, the camera, moments and pointer input keep 60.
  - Reduced-motion and still scenes skip their frames on the GPU paths.
  - Opening Settings no longer freezes the frame-pressure governor. The lighthouse beam is painted in runs, and agent atlas uploads and per-frame garbage are down.
  - The server rescans only what changed: an unchanged rescan of twenty 1 MB transcripts went from 270 ms to 3 ms. It also skips git parsing for commands with no git work, reads only the active sessions' task folders, and sends deltas that carry only what changed. WebSocket traffic is down 53 %.
  - A browser with no WebGPU adapter stops trying WebGPU on every boot.
- **Quota you can see.**
  - Codex's weekly window, its reset countdown and the credit balance reach the top bar and a Dashboard quota card. At 100 % the top bar reads CODEX LIMIT in calm lavender, while its villagers keep working.
  - Claude quota shows both reset times, and names an expired token or a rate limit instead of freezing for half an hour.
  - Row tokens lead with new tokens, with cache reads second. The spend map ranks today's sessions by spend, and "tokens seen today" says when its count began.
- **A glance that adds up.**
  - The top-bar counts add up to the agent count: a finished turn counts as IDLE and reads one word on every surface. Completed now wears parchment stone, well clear of the needs-you gold, and a rate limit reads LIMIT everywhere.
  - A working agent gone quiet is raised (`silent 18m`), never dimmed. A departed villager says so, and its open record stays.
  - Subagent rows fold into their lead's strip.
  - The link chip says RECONNECTING or STALE during an outage or on a frozen link.
  - A reload chip appears after a server upgrade.
  - One bad session no longer stalls an update, and a lost resync is retried.
  - Desktop alerts group, and a reload no longer re-sends them.
  - The sound chip tells "paused while away" from "not started".
  - Shortcuts stay out of modals.
  - Below 1280 px the top bar drops whole units instead of wrapping.
  - A tab hidden for hours no longer replays every departure when you come back.
- **The Harbor tells the truth.**
  - A push approved after two minutes still sails.
  - Pulled hulls leave instead of docking forever, and an unrelated push no longer sails them.
  - Pending pulls, PRs and commits never count as landed.
  - A rebase during a rejected push leaves one hull.
  - The departure finale follows the convoy.
  - A new PR cutter takes a free mooring.
- **The wider square.**
  - Command moved two rows back toward the lake, so the central bridge now lands on an open, paved square instead of in Command's queue.
  - On the busiest scene, time stalled by the landing fell 74 %, and no queue or work place stands within a tile of it.
  - The signpost and brazier moved with the steps.
- **Bodies where they belong.**
  - No boot spawn lands in a sealed pocket, and the boot crowd clears the gate in 8 s.
  - The Harbor pier slots and seat are reachable again: the salt crates moved to the causeway end.
  - Finished sessions wait at walkable quay places.
  - The Pharos lookout stands in view.
- **The world, mended.**
  - At the Tavern: resting patrons wear no work chip, and standers no longer hide the bar. Healthy squadmates never show the errored back.
  - Refused commands and empty searches show a neutral chit instead of a red "exit 1".
  - Light and weather:
    - The needs-you banner keeps its yellow in storms.
    - Blue hour is brighter than the night again, and pre-dawn lamps hold their strength.
    - The sea borrows less sky.
    - The sea shower crosses the map edge.
  - Buildings:
    - Open doors glow in a single soft course.
    - The Archive lancets light pane by pane.
    - The banked Forge keeps a low ember at night.
  - Villagers on the central bridge's landing and first planks no longer vanish behind its near rail, a cut that had been there since September.
  - Rate-limited villagers get their frost tint on every renderer.
  - Stack hulls hang their riding light at the masthead.
- **Tooling.**
  - WebGL2 now renders deterministically: an implicit-LOD texture read was undefined after a discard. The parity gate went from 26 failing cases to 10, all on WebGPU; one more sits on its threshold.
  - Git discovery matches git.
  - Five browser smokes run again, on isolated servers, along with new reachability, scan-budget and renderer-fallback checks.
  - `validate:full` gains five gates, and CI adds Node 26.

Validation: `gate:release` passes, including `validate:quick` (2,404 unit tests), `test:integration` and `verify:server`. `validate:full` passed after every implementation wave. `world:golden-hours` was recalibrated twice, for the blue-hour lift and then the Command move, and passes on WebGPU, WebGL2 and Canvas. `verify:render`, `world-visit-paths`, `world-state-bounds` and `browser-lifecycle` pass. `smoke:webgpu-parity` fails 10 of 36 cases, all WebGPU-only (horizon seam rows and cloud-course thresholds); WebGL2 is bit-stable. Replays of a week of real Claude and Codex sessions back the status and server numbers above.

---

## v0.58.0.1 · Oct 26, 2026 — Hotfix

- **Claude's context gauge reads 1M again.** Selecting a Claude Opus or Sonnet agent with a 1M-token context window showed `of 200.0K context` in the Activity Panel. The session list reported the right limit, but the session-detail request read the token usage without a model, fell back to the 200K default, and overwrote it. Session detail now takes the limit from the latest model in the session's own transcript.

---

## v0.58.0 — *The Moonlit Watch* · Oct 25, 2026

Night is readable, the Tavern can be read at a glance, and the town tells the truth about Claude's work.

- **Night you can see.**
  - Storms stop darkening the dusk and the night twice. The user's storm at 19:15 measures 66 mean island luma, up from 51.
  - Pre-dawn is no longer the darkest hour of the day (clear 05:00: 68 luma, up from 54), and the night sea darkens less.
  - Moonlight lights silhouettes and lifts shadows to deep indigo. Its strength is one constant, `MOONLIT_NIGHT_STRENGTH`.
  - The Command "needs you" banner keeps its gold at night instead of turning sage-green.
  - On a busy host, the GPU quality ladder no longer counts main-thread stalls as GPU load, so street-lamp pools and bloom stay on. At its lowest level, lamps and braziers keep their light slots.
  - The frame-pressure governor reads windowed CPU or GPU time instead of their sum, and restores with one shared delay and backoff, so fireflies, livestock and drift are not shed on a healthy frame.
  - Deep-night lamp pools reach further. Moored ships show one anchor light; ships under way show all their lamps.
  - The Lamplighter's Round: at dusk the lighthouse lights first, and the lamps catch inland over seven minutes. At dawn they go out in reverse. It follows the clock only.
- **The Honest Tavern.**
  - The Tavern plaque counts its patrons and shows the oldest wait on subagents (`TAVERN │ 14 · 47m`). At its eight seats it fills with honey as the full state.
  - Patrons beyond the seats stand at the bar, the veranda and the yard, not on Command's steps or the pier.
  - Patrons wear their wait: they set the tankard down at 5 minutes and slump at 15.
  - A lead stands up and faces its subagent when that child needs you or errors.
  - The waiting-on-you queue runs along Command's forecourt instead of standing on the bridges.
  - Empty buildings' boards step back, so the occupied ones carry the weight.
- **The town tells the truth about Claude.**
  - A Claude shell command is classified after its leading `cd <dir> &&` or `git -C <dir>`. Replaying a week of real calls, Bash placements at Command drop from 63 % to 16 %. Unrecognized shell commands go to the session's home district, not Command.
  - Claude publishes tool results with exit codes. Harness refusals, permission denials and Edit misses are marked as flags and never captioned "Command failed".
  - Claude subagents and teammates carry their real names, teams and colours.
  - `Agent` dispatch, `Monitor`, test and gate commands, and doc reads map to their buildings. Codex and OMP messaging tools pair villagers for chat.
  - A commit moves only the session that made it. Decoy sentry trips to the Lighthouse and the Mine are gone.
  - Codex turns carry their duration.
- **Bodies that say what is wrong.**
  - An errored villager stands still with its back to the viewer; a rate-limited one sits on the ground.
  - Pharos lookouts stand where the default camera can see them.
- **Buildings that show who is inside.**
  - Every painted pane is a room: the Archive lights up to 10 windows, Command up to 11, one per worker.
  - Occupied windows light with the street lamps at dusk and dawn.
  - Open doors show a warm lit hall at night.
  - An empty Tavern banks its hearth, like the Forge. The Forge's banked hearth is now graded and depth-sorted on the GPU path.
  - The chapel and the windmill cap join the village palette, and Command's wing roofs gain tile courses.
  - The Forge is redrawn in the Tavern and Harbor family, at the same footprint: limestone walls, a timbered gable over the forge mouth, Tavern-scale slate and no light baked onto the chimney. Its banked hearth is a dark mouth over a low ember bed.
- **A living sea.**
  - The sea takes the sky's colour by time and weather, and lit swell slopes are one step lighter, so the swell reads at the wide shot.
  - Swell sets roll slowly; with reduced motion they hold still.
  - Surf breaks along the curtain wall's foot.
  - Rain is four times denser at the wide shot, and showers cross the sea while it rains.
- **Moments the town remembers.**
  - The Mended Mark: when a command that failed with a real exit code passes again for the same agent, its broken chit becomes a stone and the agent celebrates.
  - Every verified commit counts on the Forge billet rack, whatever its subject.
  - Repo stones show their lore on hover.
  - A session's plan of three or more items closing all-done leaves one checked note at the Task board.
  - Nearby squadmates turn to face a celebrating villager.
  - Outcome chits land in the district where the body works.
- **Sound that doesn't go quiet.**
  - A turn of two minutes or more finishes with a calm knock, capped at one a minute.
  - After a reload, sound starts by itself where the browser allows it. Otherwise the first needs-you notice offers `START SOUND`, and the chip no longer claims sound is on.
  - Answering a session in the terminal softens that session's next call.
  - Settings can preview the needs-you, error and limit bells.
- **Tooling.**
  - Browser smokes launch on Linux through one shared launcher, with a `CLAUDEVILLE_CHROME` override.
  - Water hashes are integer-based, so storm-night water is bit-exact across GPU paths.
  - `npm run world:golden-hours` checks island brightness and lamp-light share at six fixed scenes on WebGPU, WebGL2 and Canvas.
  - `world:validate-ambient` covers fog and storm.
  - `verify:render`'s sound clicks hold at 3 FPS.
  - Shift-D shows the frame-pressure level, its shed reasons, and a moment counter.

Validation: `validate:full` and `world:golden-hours` pass. `world-visit-paths` still fails on two Harbor pier slots that have been unreachable since v0.57.0.

---

## v0.57.6.1 · Oct 24, 2026 — Hotfix

- **The fog banks stop flashing in, for real.** v0.57.6 delayed the frame-pressure governor's restore but did not remove the cause. On the GPU world, the fog banks were drawn twice: once as ground records, which are what you see, and once as a full-viewport pattern fill on the 2D backdrop. That second copy is invisible, because the composite's open sea is opaque below the horizon, yet it cost about 20 ms a frame at 2508×1398. Every time the governor probed down to full detail, that cost pushed the frame over budget and the fog was shed again within about 200 ms, which is the flash. The backdrop no longer draws fog, and its pre-graded fog tile is gone. At 2508×1398 with fog on, the median render time drops from 28.7 ms to 4.8 ms (4.6 ms without fog), so a host that can afford full detail now keeps the fog banks steady in overcast, rain and fog. The Canvas renderer still draws the fog with the same full-viewport fill.

---

## v0.57.6 — *The Settled Mist* · Oct 24, 2026

Overcast and stormy skies stop flickering. On a busy host, soft cloud-like shapes flashed over the sea and the island for a few frames every couple of seconds, then vanished.

- **Fog banks and ground haze no longer pop in on a recovery probe.** These shapes were the ground fog banks and the full-strength ground haze. They are the first ornament the frame-pressure governor sheds. After 1.5 s of healthy frames, the governor probes one rung down, and on a host still over budget it climbs back within about 200 ms. The weather read that live level directly, so each failed probe drew the fog for a few frames. The weather layer now sheds at once but restores only after the lower level has held for 4 s. A host that is genuinely healthy gets its fog and haze back about 4 s later. Reduced motion keeps its latched static level.

Validation: `validate:quick` is clean with 2103 tests, including a new regression test that replays three failed probes. It fails on v0.57.5 at the first probe (1712 ms). `verify:render` was not run because Playwright's bundled Chromium is not installed here.

---

## v0.57.5 — *Fleet of Foot* · Oct 24, 2026

A busy village walks smoothly again. With 25 working villagers on Linux Chrome, the World fell to 20–30 fps and dipped below 10 in bursts. The cause was not the villager count but a GPU readback on every upload of a villager's animation frame.

- **Villager frames upload without a readback.** The weapon and tool frames held by Codex villagers, and the darkened back layer of hats and accessories, were drawn on GPU-backed canvases. Composing one of them into a villager's sheet put that sheet, and through it the shared agent atlas, on Chrome's slow path. On Chrome with GL raster (the Linux default), every texture copy from that atlas then read the whole 840×3080 canvas back from the GPU: about 3–7 ms per animation-frame patch, several times per frame. Every canvas the WebGPU world uploads now stays CPU-backed, as the v0.50 atlas rule already required. An atlas patch costs about 0.2 ms.
- **No more stalls on first sight.** Foliage frames, ground marks, raking light, prop and building stamps, window glass, roof weather, ground cues, emitter cuts, attention plates and label stamps each stalled for 1–45 ms the first time they were uploaded, so the World hitched when villagers arrived, the camera panned or the weather turned. The retained ground cues stalled for up to 28 ms on each redraw. All of them now upload in under 3 ms.
- **The Chronicle stops re-planting old monuments.** Once a second, the Chronicle replays recent events, and each replayed event chose a monument tile again before the dedup check threw it away. On a long history that was a periodic main-thread stall: 384 ms at 60,000 retained records, now 0.29 ms. Planted records are unchanged.
- **Diagnostics stop costing a scan per frame.** The WebGPU world's per-frame diagnostics build their resource accounting only when the Shift-D overlay reads it.
- **Model roster tool refreshed.** `tools/model-roster.html` now lists the current Claude, Codex (`gpt-6.1-sol`, `gpt-6-astra`, `gpt-6-luna`), GLM, Grok and Gemini models, and shows the Astra worldsplitter.

Measured at 2508×1398 on an RTX 5070 Ti (Chrome on Wayland, WebGPU world), median of three alternating runs per arm against v0.57.4.1:

| Scenario | Host load | v0.57.4.1 fps (p95) | v0.57.5 fps (p95) |
|---|---|---|---|
| `dense-24-agents` | about 6 | 78 (29.2 ms) | 222 (4.3 ms) |
| `dense-24-agents` | about 15–20 | 17 (128.5 ms) | 53 (33.3 ms) |
| `readme-showcase` (31 villagers) | about 15–20 | 55 (33.3 ms) | 59 (16.8 ms) |

At host load 15–20, frames over 33 ms in 15 s fell from 199 to 58 on `dense-24-agents` and from 56 to 11 on `readme-showcase`.

Pixels: an in-page mirror compared each moved canvas byte for byte against a GPU-backed twin. Twenty match exactly. The material-channel sidecar differed by 1 LSB, so it keeps its GPU backing. Three show raster rounding:

- The accessory back layer differs by at most 1/255 in a colour channel, on about 9% of its pixels. It now rounds as hood overlays already did.
- The soft ellipse shadow edges of prop stamps differ on 0.2% of pixels.
- The retained ground cues' fractional-scale edges differ on 0.03% of pixels, all with alpha under about 40.

Validation: `gate:release` is clean with 2102 tests, including a new monument replay regression test and a lazy-diagnostics test. It ran with `GIT_CEILING_DIRECTORIES` set to the temp root, because a stray repository there made the worktree-pointer fixture walk up into it. `verify:architecture` is clean. `verify:render` was not run because Playwright's bundled Chromium is not installed here. The benchmarks ran on system Chrome instead.

## v0.57.4.1 · Oct 19, 2026 — Hotfix

- **A fading ship still sails on its push.** A docked commit that dropped off the server's list for one update started fading out. If it came back in the next update together with the push that landed it, the fading ship ignored the push, was put back at its mooring, and stayed there. A returning ship now docks again before that update's pushes apply, so it sails with them.

## v0.57.4 — *Clear Moorings* · Oct 19, 2026

Commits that reached `main` through a pull request now leave the Harbor, and the live Harbor no longer keeps ships a page reload would drop.

- **Merged pull requests sail.** Commits whose work reached the default branch under other shas now count as landed:
  - A squash merge counts when, at some commit on the default branch since the branch forked, every file the branch changed read exactly as on the branch tip. Later edits to those files on `main` do not undo it, so a branch merged through a release PR leaves too.
  - A rebase merge or a cherry-pick counts per commit whose patch `main` carries.
- **Pushed ships no longer come back.** A branch pushed for a pull request, squash-merged on GitHub and then pruned by `git fetch --prune` re-docked its commits, because no remote branch contained them any more. They now stay gone.
- **The Harbor no longer needs a reload.** A ship left only when the page saw its push. A commit the server stopped listing, or one whose session ended before the push, stayed docked until a reload. Now a docked ship that no session reports any more fades out, as a reload would drop it, and docks again if a session reports it later.

## v0.57.3.1 · Oct 18, 2026 — Hotfix

- **Long waiters drink again.** An orchestrator waiting on its subagents for more than about two minutes sat at the Tavern without drinking. A wait that long marks the session stale, and stale bodies froze the drink animation on its rest frame. A sip is not a claim about live work, so stale patrons now keep drinking, as the drawn tankard already did. Reduced motion still holds every patron at rest.

## v0.57.3 — *A Round for Every Hall* · Oct 18, 2026

The pint is now open to every harness. Claude Code and Codex orchestrators waiting on their subagents join omp's at the Tavern.

- **Claude Code orchestrators drink while their subagents work.** A lead whose turn ended with background subagents still running goes straight to the Tavern. It no longer winds down and walks to the gate. When its last subagent finishes, it heads home. A foreground subagent call counts after a minute, like omp's wait.
- **Codex waits add up.** Codex waits on its agents in short `wait_agent` slices. The minute now counts across the slices, so a Codex orchestrator reaches the Tavern too. Any other tool sends it back to work at once.
- **Codex's code-cell wait is not a subagent wait.** A bare `wait` counts only for omp, where it waits on jobs. In Codex it polls a code cell.

## v0.57.2 — *The Waiting Pint* · Oct 18, 2026

Orchestrators that are waiting on their subagents now go to the Tavern for a drink.

- **Long waits go to the Tavern.** An agent that has waited a full minute on its subagents (a pending `wait` or `wait_agent` call, as in omp or Codex fan-outs) now leaves Command and takes a rest seat. The Tavern's bar and beer garden come first, and the agent drinks there. When the wait ends, the agent stands up and goes back to work.
- **Why the Tavern was empty.** Only idle villagers took a seat, but every provider now reports turn state, so a live session is almost never idle. A long wait on subagents was counted as work at Command.

## v0.57.1.1 · Oct 15, 2026 — Hotfix

- **The Lighthouse beam no longer vanishes behind the new tower.** When the beam swept toward the viewer, the tower and the keeper's cottage hid it, and only a stub showed below the building. The beam is now hidden only by walls that really stand in front of it. It leaves the lantern in one piece at every angle and crosses the tower face and the cottage roof when it passes in front of them.

## v0.57.1 — *The Keeper's Light* · Oct 15, 2026

The village's buildings now share one palette: the Tavern and Harbor's dark oak, pale limestone and slate-blue roofs. A new Pharos Lighthouse completes the coast.

- **A new Pharos Lighthouse.** The dark square obelisk is replaced by a round tower of pale coursed limestone. A railed gallery circles its lantern room, and a slate-blue cone tops it. A half-timbered keeper's cottage stands at its foot, and its door faces the visitors. The beacon still burns in the lantern and the night beam still sweeps the sea. The windows, smoke, gull perch and occupancy pennant are re-seated on the new art. It was generated with PixelLab in the Harbor and Tavern style.
- **One roof colour across the village.** The Task Board and Archive roofs were teal, the Forge's near-black indigo and the Command's slightly cyan. All now use the Tavern and Harbor slate. The Command's gilt dome keeps its own blue.
- **A lighter Forge.** Its charcoal walls are now the village's pale masonry, a shade sootier than the Command. The iron chimney cap, anvil and tool rack stay dark.
- **The anchor washed up on the shore.** The beached anchor below the Lighthouse moved to the point's beach, clear of the new cottage. No props were added.
- **Roof colours can't drift.** The roof palette is now a named ramp in the art palette. `npm run world:validate-buildings` fails if any landmark roof leaves it, and `npm run sprites:harmonize-roofs` brings a regenerated roof back onto it.

## v0.57.0 — *The True Moorings* · Oct 15, 2026

The Harbor, rebuilt from the keel up. It now understands worktrees and branches, its ships sail bow-first through open water to the horizon, and the Harbor Master's house finally belongs to the village.

- **A new Harbor Master.** The old steampunk guildhall, the last landmark outside the village's style, is replaced by a half-timbered harbour house with a glowing tide-clock turret. Its dressed-stone quay now meets the island shore, and three long timber piers reach into the basin. It was generated with PixelLab in the same style as Command and the Tavern. Its windows, crane, door and release bunting are redrawn from the new art. The salt crates and bollards moved to the beach beside the quay; no props were added.
- **Worktrees belong to their repository.**
  - A linked worktree, a subdirectory session and the main checkout are now one repository. Before, each worktree took its own mooring under its folder name, such as "agent-a1b2c3", and its ships never left after the work was merged and pushed from the main checkout.
  - A worktree's branch moors with its repository as its own squad, under a notched worktree pennant.
  - The sidebar and Dashboard list worktree agents under their repository, marked `wt <name>`.
- **Ships leave when their commits reach the remote.**
  - A ship departs when the server confirms a remote branch now contains its commit, so a push from any checkout sails the right ships.
  - `git push -u origin HEAD`, or a first push before the branch is known, no longer sends every branch to sea.
  - Tag-only pushes, branch deletions and `feature:main` refspecs sail only what they publish.
  - A rejected push bounces its ships once and does not replay with every later commit. A successful retry turns them back out to sea.
- **Commits are counted honestly.**
  - Failed commits, "nothing to commit", and commits blocked by a hook no longer make ships.
  - A rebase or amend replaces its ships instead of doubling them.
  - Commits run in temporary repositories are no longer filed under the session's own repository, and leftover phantom ships retire.
  - The same commit seen from several sessions or branches is one ship, and it follows the branches that still contain it.
- **Codex commits reach the Harbor.** Current Codex sessions record shell work in a format ClaudeVille did not read, so their commits and pushes were invisible. They are read now.
- **Claude sessions report outcomes.** Whether a Claude Bash git command succeeded or failed now reaches the Harbor, with the failure's first line as its reason.
- **Credentials stay out of the village.** Passwords in remote URLs, auth headers and token assignments are redacted from every git field sent to the browser. Branch names and commit subjects are left intact.
- **Ships that sail properly.**
  - Moored ships glide to their berths instead of jumping, even when the harbour reshuffles.
  - Every hull now has two authored views plus mirrors, so ships sail bow-first in every direction. Before, 95 % of arriving ships sailed backwards.
  - Routes follow a channel graph checked against the real water, so ships no longer sail across the lagoon spit or the Harbor's quay.
  - Speed follows the route's length, convoys sail in line astern, and departures sink hull-down past the north-east horizon.
  - Ships moored at anchor swing together with the wind.
- **Fleets moor at the Harbor.**
  - The four most active repositories berth in the channels between the Harbor's piers; others moor along the coast.
  - The largest hulls moor past the pier heads.
  - No hull overlaps a pier, the quay, a wall or another hull, even with a hundred commits waiting.
  - A busy harbour consolidates its largest fleets into stack hulls sooner, so a hundred commits draw as about thirty-five hulls.
  - Detached-HEAD and failed fleets stack too.
- **New fleet art.** The seven ship classes, skiff to flagship, are regenerated with PixelLab in the new Harbor's style, each one larger than the last. The stack hulls are now flotillas: a rafted trio, a brigantine with boats alongside, and a flagship ringed by boats. The crab pots and beacon buoy are redrawn in place.
- **Ships light up at night.** Hulls carry stern and masthead lamps from dusk to dawn, with a warm glow and a shimmer on the water. The Harbor, its clock and the Lighthouse stay the brightest lights.
- **A Harbor you can read.**
  - Ship colour is the repository's colour everywhere, matching its agents. The branch is shown by the pennant's shape: swallowtail for the default branch, burgee for a feature branch, notched for a worktree branch.
  - At survey zoom each repository shows one plate with its total. Branch plates and commit hashes appear from z2.
  - The sidebar, the Harbor plaque, the building panel and the mooring labels share one format, list failures first, and always show the count.
  - A failed or rejected push stays visible in the sidebar with its reason until the next successful push. It is logged in the Chronicle under the agent's name.
- **Click a ship.** A fleet card lists the fleet's commits with subject, short hash, age and author (or "seen by" the agent that found it), plus the last push and its reason. Agent chips select the agent. Ledger rows in the sidebar, the building panel and the Dashboard open the same card and fly the camera to the fleet. The card works from the keyboard and as a bottom sheet on `/m/`.
- **The Dashboard shows the Harbor.** Each lane shows its branch and a harbour chip with its waiting and failed counts, kept live while the World is paused.
- **Smaller fixes.** The Lighthouse's night beam no longer paints a stripe down the tower. Cargo crates stand in one pile by the crane instead of floating on the water. Empty moorings hide their marker.

Validation: `gate:release` and `validate:full` are clean, with 2088 unit tests and 3 integration tests passing. 257 new harbor tests, plus a server-path integration test, cover the identity model, departures, rewrites, redaction, motion, pier berths, water bounds and lamps, many of them on real temporary repositories with worktrees, submodules and a bare remote. `verify:render` passes, and the sprite, building and terrain validators are clean. In a 10-minute, 14-repository simulation, no ship stood on land, none jumped, and fewer than 0.5 % sailed stern-first. Four independent adversarial review passes ended with no blocking issue. The new server was run against real repositories with eight linked worktrees, and every ship matched what git reports. Frame times with 103 commits matched v0.56.0 on the Canvas renderer. The Harbor and its fleets were reviewed by eye by day and night on the WebGPU and Canvas renderers.

---

## v0.56.0 — *The Second Muster* · Oct 15, 2026

The rest of the village gets the hero treatment. GLM, Sonnet, Haiku and GLM Flash have new bodies, the DeepSeek rangers step out of the grass, and every one of them now thinks, celebrates, reads and drinks with its whole body.

- **GLM, the Vermilion Grandmaster.** GLM was a small, plain monk. He is now a robed elder with a long white beard and a jade mala that glows at night, and every pose is redone. **Half of all GLM agents are now the Wandering Abbot**, a second body in a tasselled straw hat with a small backpack shrine.
- **Sonnet, the Cobalt Spellwright.** Sonnet's staff used to come and go between facings, and her book changed with every turn. She now holds a crescent-crystal staff on every facing and in every pose. She was also taller than Opus; she now stands between Haiku and Opus.
- **Haiku, the Moss Apprentice.** The apprentice was the tallest villager (74 px) and drawn in a different style from everyone else. She is now 49 px, in the village style, with her wand always in hand.
- **GLM Flash, the Ember Acolyte.** Rebuilt in GLM's style as his young pupil. He is the first villager outside Codex with a run cycle.
- **DeepSeek out of the grass.** The DeepSeek Flash scout, shortbow scout and longbow ranger (low/medium, high and xhigh/max effort) were dark green on green grass. Their garments are now lifted to a lighter jade, so cloaks, bows and quivers read at every zoom. All three rungs have new poses, the ranger and scout have a new read with the book held at chest height, and the stretched raised arm in their wait poses is gone.
- **Fable** keeps her body and gains read (she opens her storybook), gaze, think, celebrate and drink.
- **Every sprite named above now thinks, celebrates and reads with its body.** All of them also drink at the Tavern with a tankard drawn into the sprite.
- **Hero polish:**
  - Sol and Luna, plus their second bodies, now shade their eyes while reading and searching instead of standing still.
  - Astra drinks at the Tavern, raising the tankard to her closed visor.
  - The Opus, Sol, Luna and GLM second bodies can now sit on Command's steps and the pier kerb.
- **Action icons for DeepSeek and GLM.** The read, work, think, talk and celebrate icons by the hand were drawn only for Claude and Codex agents. DeepSeek and GLM agents, including GLM run through omp, now show them too.
- **Sprite tooling.**
  - `scripts/sprites/value-lift.mjs` lightens a sprite's green garment ramp without new generations.
  - The runbook now covers the PixMiniMax wait for hats and hoods, and why a pose-strip prop map must cover every facing.
  - A new dev scenario, `?sim=1&scenario=model-lineup`, brings the reworked cast beside Opus and Luna.

Validation: `gate:release` is clean, with 1830 unit tests passing, including new tests for the action icons, GLM's two bodies, unarmed run cycles and the lineup scenario. The sprite, channel and emissive validators are clean, and `verify:render` passes. Every new pose was reviewed by eye, and the cast was checked in the village on the GPU renderer by day and the Canvas renderer at night at the Tavern.

---

## v0.55.1.1 · Oct 14, 2026 — Hotfix

- **The open-front Tavern now reaches every browser.** The Tavern's art changed after the sprite cache version was last bumped, so a browser that had loaded the first draft kept showing the closed inn, even after a hard refresh. The cache version is bumped, and the open-front Tavern loads on a normal refresh.
- **A clear beer garden.** The willow clump on the Tavern's bank is gone: its large willow stood right in front of the beer-garden tables, and a small oak grew in the aisle between them. No props were added.

Validation: `gate:release` is clean. The beer garden was checked in the simulated village.

---

## v0.55.1 — *The Charted Strait* · Oct 14, 2026

Ships in the Commit Lagoon no longer sail across the world ash's islet.

- **Lagoon routes go around the islet.** The three lagoon departure routes were drawn before the islet and its great tree were planted in the lagoon's mouth, and cut straight across them. Every route now leaves through the channel south of the islet, rounds its east end and stands out to sea north-east of it. A ship that starts east of the islet no longer turns back west across it.
- **Storage transfers go around too.** Ships carried into the lagoon from the harbour now come in by the same channel; one path used to pass the middle of the islet.
- **No more ships moored on land or out of sight.**
  - The lagoon's Center anchorage, which had been left behind the Tavern's roof, now sits in open water west of it.
  - The East anchorage, which had been on the Lighthouse's grass, now sits in open water north-east of the islet.
  - The lagoon's ledger marker moved off the islet's sand.
  - Any docked lagoon ship is pushed clear of the islet.
- **A regression test** (`scripts/tests/lagoon-islet.test.mjs`) checks every lagoon anchorage, and every departure route from each one, stays clear of the islet.

Validation: `gate:release` is clean, with 1825 unit tests passing, including the new lagoon test. In the simulated village, docked lagoon ships sit in open water, and a pushed convoy sails out through the south channel without crossing the islet or the tree.

---

## v0.55.0 — *The Open Tap* · Oct 14, 2026

The Observatory, which only web-search agents ever visited, is gone. In its place stands the Tavern, an open-front inn where idle agents go for a pint. It replaces the green benches as the village's place to rest.

- **The Tavern.** A new open-front inn stands on the Observatory's spot. The ground floor is a plank veranda under timber arches, with the bar, ale kegs, stools and hearth in plain view. It was generated with PixelLab in the same style as Command. No tool works there; it is a place to rest.
- **Idle agents go for a pint.**
  - All eleven green benches are gone. Idle agents now prefer the Tavern: three stools at its bar and two trestle tables (five seats) in its beer garden, with an even stronger pull at night.
  - Command's steps and the harbour pier kerb still take any overflow.
  - About half of finished agents stop at the Tavern for a last pint before leaving through the gate.
- **Drinking.**
  - A seated patron holds a wooden tankard and sips every 7–15 seconds, each on its own rhythm.
  - Opus, Sol and Luna, plus each one's second body, have a real drinking pose, with the tankard drawn into the sprite and raised to the mouth.
  - With reduced motion on, nobody sips.
- **Drinking at the bar.** Agents can sit inside the Tavern's open bar. The veranda and bar floor are now walkable. The front beam, posts and arches are redrawn in front of the patrons, so they sit behind the beam and in front of the bar, on both the GPU and Canvas renderers. Their names stay readable.
- **A Tavern that lives at night.** The windows, the bar's lanterns and the hearth light up, and the chimney smokes, only while patrons are seated. Patrons still don't count as workers, so they open no doors and move no building parts.
- **Web research moved to the Portal.** WebSearch, WebFetch, curl and other web tools now send agents to the Portal ("Browser, web research and remote tools"). Gemini and DeepSeek agents now default to the Portal and the Archive as their home buildings.
- **Music.** The Observatory's shaker parts moved into the Portal's row in every piece, so the town band's groove holds.
- **Simulation.** A new dev scenario, `?sim=1&scenario=tavern-evening`, shows idle agents filling the Tavern at night.

Validation: 1822 unit tests pass, including new tests for the Tavern's routing, seating, patron light, sip clock and bar floor. The building, terrain, ambient, sprite, sprite-channel and architecture validators pass. `verify:server` passes, and `verify:render` passes with no console errors. The local `audio:probe` passes every music, stem and margin check; its only failures are real-time timing checks that also fail on a clean checkout of v0.54.0. The Tavern, its bar and its drinkers were reviewed by eye, day and night, on both the GPU and Canvas renderers.

---

## v0.54.0 — *The Moonforged Muster* · Oct 13, 2026

The four busiest villagers (Luna, Sol, Astra and Opus) got a visual overhaul: a new Luna, fixed and fuller poses, body variants so a crowd of one model no longer looks identical, and night glow.

- **A new Luna.** GPT-6 Luna, the most common villager, was a thin silver figure with 16 colours. She is now a silver moon-knight with a tall crescent crest, a silver ponytail and a starry navy cape. Every animation was redone for the new body: walk, idle, read, wait, work, sit and run. Her saber is re-fitted to the new hands.
- **Agents think and celebrate with their whole body.** Instead of a small icon by the hand, a thinking agent rests its chin on its hand and an agent with a verified success raises a fist. This applies to Luna, Sol, Astra and Opus on the four facings agents rest in; other facings and models keep the old icons. The thought icon steps aside when the body shows the pose; the release crown stays.
- **Opus fixes.**
  - Her "waiting for you" pose no longer shows a huge, misshapen raised arm; the hand now rises beside her hat.
  - She reads from a spellbook while keeping her staff, instead of a drawn-on book icon.
- **Body variants.** Opus, Sol and Luna each have a second body, and each agent keeps one for its whole life:
  - Opus: a hooded scholar.
  - Sol: a sun-paladin under a sunburst crown.
  - Luna: a winged knight with a glowing crescent crest.

  Each variant has its own read, think, celebrate, wait and work poses, and the Codex variants hold their weapons. The model is still readable from colours and gear.
- **Night glow.** Astra's violet visor and Sol's reactor core now glow after dusk. Sol had declared a glow but never actually had one.
- **A better street lantern.** The lantern used across the village (15 placements) is now a slim iron post lantern instead of a tiny lamp on a dark slab, with its glass still lit at night. No props were added.
- **Sprite tooling.**
  - `scripts/sprites/stage-animation-strip.mjs` turns any animation on a character's PixelLab rig into a strip group, with feet seated on the anchor.
  - `scripts/sprites/measure-wrists.mjs` proposes weapon-grip wrist tables from PixelLab skeleton estimates.
  - The strip scripts no longer pay twice after a network blip or miss a finished run animation.
  - `models.json` rows accept `spriteVariants`.

Validation: `gate:release` is clean, with 1817 unit tests and both integration tests passing. Every new pose passed the feet audit on the facings it ships, and each was reviewed by eye. `verify:render` was not run (its Playwright browser is not installed on the release machine). On the live village the world boots with no console errors, and the new Luna, Sol's variant with its greatblade in hand, Opus's variant and the new lantern were checked in view.

---

## v0.53.1 — *The Lifted Stones* · Oct 12, 2026

The Chronicle monuments read as tombstones scattered across the districts, so they are gone. The village still keeps its history; it just no longer marks every commit with a stone.

- **No more monuments.** The cairns, rune stones, gold-banded obelisks and three-stone founding markers no longer appear in the world. Their hover tooltip, the click-to-open stone ledger and the motes over major stones are gone too. The four `monument.*` sprites are deleted.
- **What still answers a commit.** Commits are still recorded, so the release crown over the sloop, the Harbor's gold day pennant, the building decorations earned over time and the milestone banners all work as before.
- **Repo standing stones stay** on the Harbor quay, but no longer show a tooltip on hover or open on click. They only did because they shared the monuments' hit test.
- **Leaner trails code.** The ambient-trail cache and direct-draw paths, unused since v0.33.0 hid ambient trail history, are removed along with their helpers. Trails look and behave exactly as before.
- **The world-state smoke runs again.** `scripts/smoke/world-state-bounds.mjs` had been failing on two stale checks. It now checks monument records are kept and released, that ambient trail history stays hidden, and that a selected agent draws a short newest-first route.

Validation: `gate:release` is clean with 1816 unit tests and both integration tests passing, and the world-state smoke passes. `verify:render` was not run (its Playwright browser is not installed on the release machine); on the live village the world boots with no console errors and no monuments in view.

---

## v0.53.0 — *The Pocket Hamlet* · Oct 12, 2026

ClaudeVille now runs on a phone. When agents run on the phone itself (for example in a Linux environment on Android), open `http://localhost:4000/m/` in Chrome. It's the same village, with a layout that fits a narrow screen and real touch controls.

- **Touch controls in World mode.** Drag to pan, pinch to zoom (it settles on the nearest zoom step), tap to select, and long-press a building, ship, monument or agent for the details a mouse gets on hover. A drag or pinch never selects by accident, and a tap that lands a little off an agent still selects it. These work on any touch screen, including `/`; mouse, wheel and keyboard behave exactly as before.
- **The `/m/` mobile layout.** The town fills the width.
  - The agent list is a drawer that opens from a tab at the top-left and closes when you pick an agent.
  - Agent details open as a bottom sheet in portrait, so the town shrinks above it instead of being covered. Landscape keeps the right-hand panel.
  - The top bar fits on two rows, and buttons are at least 44 px.
  - Popovers stay on screen, Dashboard cards stack into one column, and pull-to-refresh no longer reloads the page.
  - Hidden on phones: the token ledger, the version, the clock, and the desktop-alerts button (Android Chrome can't show page notifications).
- **The Canvas world by default on `/m/`.** On a Galaxy Z Fold 7 the Canvas world held 60 fps where the resident WebGL world managed 10–20. A `?renderer=` in the address still wins.
- **Installs as its own app.** "Add to Home screen" from `/m/` opens the mobile layout.
- The desktop layout at `/` is unchanged; the mobile layout lives in its own stylesheet that only applies on `/m/`.

Validation: `gate:release` is clean, with new tests for the touch gestures and the `/m/` route. `verify:render` was not run (its Playwright browser is not installed on the release machine). In a headless phone-sized browser (412×915 and 750×830) the drawer, sheet, pan, pinch, tap and long-press work with no page overflow, and the desktop layout measures identically before and after. Not yet tried on a real phone.

---

## v0.52.0 — *The Cleared Commons* · Oct 11, 2026

The island had filled up with props and trees over the last visual passes and read as cluttered even with few agents. It now carries about a third less, chosen by where agents actually walk, and keeps its light at night.

- **Paths are clear.** Nothing big stands on the gate avenue or a plaza lane anymore: the avenue stall, the notice pillar, the milestone, the Command plaza stall and the cart in the Forge yard are gone.
- **No more random piles.** Crowded spots keep one centrepiece each: the Observatory quay, the Archive bank, the south lawn, the lily pond, the mine yards, the Archive west lawn and the lagoon. Outside the farm, no spot holds more than three props within a tile and a half.
- **Trees stand on dry land.** Trunks now keep clear of the water's drawn edge, so no tree stands in a river or the lagoon. Willows may still root at the bank. Trunks keep 0.9 tile apart, so crowns no longer stack on one another, and trees keep off the main avenue's verge. Trees went from 142 to 100.
- **Night stays lit.** The lamp chain keeps one post per stretch instead of pairs, each throwing a wider pool. Command's watchfires now light the plaza, and the braziers moved from the lanes to the verges. More of the village's paths are lit at night than before.
- **The farm stays.** Its goat now grazes in the paddock instead of nosing into the Archive's wall.
- **Withdrawn:** the unnamed watermill and the dusk-ledger day stone, which stood in the Archive's foot traffic.
- A new density test caps the number of standing props and checks the tree rules, so the clutter cannot creep back.

Validation: `gate:release` is clean with 1807 unit tests and both integration tests passing, and `verify:render` is clean. On the live village, night lighting reaches 42 % of path tiles (31 % before). Command's west plaza mouth is a little dimmer: its only light stood on the lane itself.

---

## v0.51.3 — *The Hushed Crowd* · Oct 11, 2026

A swarm of agents turned the World into a wall of overlapping thought bubbles and spent frame time on all of them. Thoughts now run on a budget: a few readable bubbles at once, the same cost at any crowd size.

- **At most eight thoughts at once.**
  - Speakers are ranked by the freshest line. The selected and hovered agents always show theirs.
  - A shown bubble keeps its seat for 4 s before a newer line may take it, so it can be read. In a quiet scene nothing competes and a line stays for its full window.
  - Each new line now shows for 10 s instead of 30 s.
- **Thoughts no longer overlap.** A speaker with no free spot used to take the least-overlapping one. Now it shows no bubble that frame: its head glyph returns and its line stays in the Activity Panel. Only the selected or hovered agent may still overlap.
- **Older lines only when it is calm.** The two faded rows above a bubble appear when four or fewer agents are speaking, or on the selected or hovered agent.
- **Bounded cost.** Ranking reads no text, so only the top 24 speakers build and place a bubble each frame. A speaker that walks out of view drops its placement instead of keeping it stale.
- The Shift-D "suppressed bubbles" count now reports how many speakers the budget filtered.

Validation: `gate:release` is clean, with new thought-layer tests for the budget, ranking, seat hold, overlap rule and older-line rule, and `verify:render` is clean. With 50 speaking agents, v0.51.2 drew 50 bubbles with 110 overlapping pairs at about 2.1 ms per frame; this build draws 8 with none overlapping at about 0.45 ms, and stays at about 0.46 ms with 100 agents.

---

## v0.51.2 — *The Thronged Hall* · Oct 10, 2026

With many agents working in one repository, the World froze while loading and never recovered. A large crowd now loads and keeps running.

- **No freeze when a crowd shares a repository.**
  - The cause was the bookkeeping that tracks how well each pair of villagers knows the other, not the thought bubbles.
  - Every session in a repository carries that repository's commits, and each commit is credited to every pair of villagers working there. 85 sessions sharing 91 commits make 3,570 pairs, but the cache holds 1,024.
  - Once the cache was full of unsaved pairs, every refused pair rescanned the whole cache. Every agent update also replayed every waiting villager's full commit history against every peer. The page locked up before the save that would have freed space could run.
  - A full cache now refuses new pairs instantly and stops that replay at the first refusal. Waiting villagers retry only after a save frees space, one per update, so a crowd that outgrows the cache catches up over a few saves instead of in one burst.
  - Recording an interaction no longer re-scans the pair's history of past interactions.
- With 85 sessions sharing 91 commits, the first load takes about 95 ms instead of never finishing. While the backlog drains, no single agent update costs more than about 11 ms, and once it has drained, unrelated updates cost nothing.

Validation: `gate:release` is clean with 1804 unit tests and both integration tests passing, including a new crowded-repository case that fails on v0.51.1, and `verify:render` is clean. On the maintained village with 112 live sessions, v0.51.1 froze while loading; this build loaded and kept rendering, at the same frame rate as a run with the relationship bookkeeping switched off.

---

## v0.51.1 — *The Kindled Night* · Oct 10, 2026

Night on the island used to fall flat and grey. Now it stays its own scene, a cool moonlit blue under warm lights, and it is as worth watching as the day.

- **A moonlit night instead of a grey wash.**
  - The night and deep-night grades keep more colour and pull less toward grey. They also take a bluer moonlight tint and darken the screen edges less.
  - The dusk-to-night brightness order and the cool sea are unchanged. Dawn, day and dusk are untouched.
- **The Pharos burns like a fire.**
  - The lighthouse light is now a warm fire palette instead of cool electric white.
  - The flat light sheet, the blade-like lens flashes and the second opposite beam are gone.
  - One mirror beam sweeps slowly. It is a widening cone from the lantern down to the sea, with dithered edges.
  - On the water it becomes warm glints riding the wave crests, instead of a block of white dots.
  - The lantern has a breathing halo that brightens as the beam turns toward you, plus embers and crown smoke.
  - All of it follows the clock only, as before: none by day, and nothing reads agent state.
- **A lit village.**
  - Fourteen new lanterns along the roads, bridges, plaza approaches, gate avenue and Harbor quay join the existing lamps into one connected chain.
  - They light on the clock only, and windows still light only for working agents.
  - Lamp pools now fade out over six dithered steps instead of ending as flat orange discs. Their total brightness is lower than before.
- **Night magic.**
  - The Mine's rock crystals glow cyan with a faint halo. Its quota, cart and assay pieces are unchanged.
  - More fireflies, glowing longer, now show at the wide shot.
  - Pale-teal spirits drift round the great ash tree every night.
  - On clear nights, starlight glints twinkle on the wave caps and give way to the moon path as the moon grows.
- All of this works the same on WebGPU, WebGL2 and Canvas. Reduced motion holds every new effect on a still frame, and the frame-rate budget sheds it under load.

## v0.51.0 — *The Living Isle* · Oct 09, 2026

A round for the peripheral, all-day viewer. The town now goes where the work goes, shows every thought, tells you what is waiting without making you read, and stays alive between commits.

- **The crowd goes where the work is.**
  - Lower-case tool names (`read`, `grep`, `task`, `yield` and others) now map to the right buildings, so Oh My Pi reads land at the Archive and dispatches at Command instead of piling onto Command.
  - Token receipts no longer pull every body to the Mine; the Mine's cart carries them instead.
  - Working bodies now commit to a place for about five seconds instead of shuttling every 1.6 s.
  - Sessions with no tool signal settle in a stable home district weighted by project and live load.
  - Busy landmarks form authored lines and outer rings instead of blobs.
  - Idle villagers alternate between sitting and strolling to scenic points.
  - Working agents run short, truthful errands between tool calls, real itineraries are walked stop by stop, and finished sessions wind down via the quay or a bench before the gate.
  - A daypart table shapes all of the above, and routes prefer lanes, avoid congestion and vary per villager.
- **Every thought stays on screen.**
  - Crowded bubbles are no longer replaced by dots: a 2-D placement search with elbow leaders, a reservation that covers the whole drawn column, and sticky slots keep each thought visible and still.
  - Speakers behind buildings lift their bubble over the roof.
  - Each bubble carries a repo-colour pennant chip.
  - Identical-line merges now require the whole thread and its attribution to match.
- **Signals you can read from across the room.**
  - A Command gate banner hangs while anyone needs you; its drop length grows with the oldest wait.
  - One shared 1 / 5 / 15-minute ladder scales beacons, plate notches and queue candles.
  - The Command plaque gains an exact attention cell, and the top bar shows the oldest wait.
  - Walnut tabs count agents who are off-frame.
  - AUTO is much calmer, and automatic poses keep the island centred.
- **Meaning on the ground.**
  - Oh My Pi now publishes tool outcomes, so pass and fail marks appear at the building that owned the call.
  - Sessions that exit leave through the gate right away.
  - Squads get a leader pennon and ground tethers, and every villager gets a quiet repo-colour ring.
  - Shared-file collisions show without selection.
  - The Command plaque musters each wave (`out ▸ returned`).
  - The Task board shows the fleet's plans when nothing is selected, and plan-mode agents study at the Task board.
  - Repos plant standing stones that grow with their lifetime commits.
  - A dusk ledger stone records the day's shipped, mended and waited counts and tokens.
  - `docs`, `test`, `chore` and PR merges plant monuments.
  - PR cutters moor and sail in on `gh pr create` and `gh pr merge`.
  - Unnamed lead sessions keep one biography per repo.
  - Chronicle monuments, which never drew on WebGPU, now render on every backend.
- **A world that lives between commits.**
  - Songbirds, fireflies and seasonal drift now appear at the wide shot, and summer dragonflies hover over the lilies.
  - A date-seeded scheduler brings a lone cloud shadow across fair days, gull fishing runs, heron hops, duck days and nights, schools that scatter, and far-sea whales, dolphins and gull wisps in the open water.
  - Gulls lift at dawn and wheel inland ahead of squalls.
  - The Archive bell swings at noon.
  - Hearths warm the gatehouse and shrine at night without lighting empty workshops.
  - Seasonal dressing marks solstice, equinox, midsummer, harvest and weekends.
  - Livestock graze a farm paddock, and a stag visits at dawn.
  - Grass ripples under gusts on every backend, and an aurora hangs over clear winter nights.
  - No ambient vessel was added: ships remain a git channel.
- **A richer island.**
  - Twelve robe-hue variants and fourteen cosmetic hats individuate bare-headed bodies.
  - Baked ground plates are stripped from nine props, and the market stall and monuments are re-toned.
  - Seven new ground textures, birch, maple and a poplar avenue.
  - About forty set-dressing props across the harbour, workshops, Mine, avenue, farm, gardens and wetlands.
  - Wall bays with ivy, stairs, braziers and barrels.
  - An offshore backdrop of sea stacks, a wreck, a far hamlet and a beacon rock.
  - Four quiet landmarks: a windmill with wind-driven sails, a watermill, a wayside chapel and a ruined tower.
  - Sol and Luna run on urgent legs, sword in hand.
- **Diagnostics.** Shift-D adds rolling behaviour metrics and an ambient audit, and `npm run world:validate-ambient` checks ambient coverage. The compositor cache was evicting composites still being drawn every frame, which held the median frame interval at about 200–233 ms (roughly 4 FPS) with nine waiting villagers. Recently drawn composites are now kept, and that scenario is back to its v0.50.2 median of 16.7 ms.

Validation: `validate:full` is clean with 1781 unit tests and both integration tests passing, and `verify:render`, `world:validate-ambient` and `sprites:channels-validate` are clean. In headless Chromium with hardware GL at 1624×789 DPR 1.5, the median browser frame interval (180 rAF samples) was 16.7 ms on `no-agents`, `dense-24-agents`, `many-waiting` and `readme-showcase`; p90 ranged from 16.7 ms to 50 ms (`readme-showcase`). These are page frame intervals, not backend-attributed GPU timings. Visual changes were judged in-world on WebGPU and Canvas.

---

## v0.50.2 — *The Quiet Council* · Oct 05, 2026

Villagers' thought bubbles used to disappear and return together as crowd pressure changed the World's shared annotation mode. Each agent now speaks on its own cadence.

- **Independent thought windows.** Each new thought gets a 30-second display window from client receipt. Repeated snapshots of the same thought do not restart its timer, and a new thought refreshes only that villager's window. Older thoughts keep their original deadline rather than returning with the next line.
- **No village-wide bubble flashing.** GPU speech visibility no longer follows the shared full, compact, or minimal annotation mode. Existing overlap handling, building occlusion, and attention framing still keep the village readable.

Validation: 1531 unit tests and both integration tests passed; `gate:release` and `verify:render` are clean. Five new regression cases cover independent expiry, duplicate snapshots, new thoughts, expired history, and GPU annotation-mode changes. The updated bubbles were also checked on the maintained local village.

---

## v0.50.1 — *The Full Muster* · Oct 04, 2026

A busy Oh My Pi history could leave the village empty while agents were working: once the sessions folder held more than 4,096 transcripts, the newest sessions were never discovered at all.

- **Live Oh My Pi agents always answer the muster.** Discovery tracks at most 4,096 transcripts, and it used to fill that budget in filesystem order: project by project, alphabetically, descending into every session folder on the way. A store with 4,426 transcripts, one old session alone holding 990 nested agents, ran out of budget before it reached the newest session of the last project, so a live Opus agent, its four Sol workers and its advisor never appeared, while a session in an earlier project did. Discovery now lists project folders first, then visits session trees newest-first by their `<timestamp>_` name; nested agents rank with their parent. Above the cap, the oldest sessions are dropped. On that store all nine live sessions now appear in one 200 ms cold pass, where only two appeared before.

Validation: 1526 tests passed, including a new over-cap discovery case that fails on v0.50.0.1. `gate:release` and `verify:server` are clean. On the real 4,426-transcript store, a fresh adapter now reports the Opus lead, its Sol advisor and four Sol workers alongside the session that was already visible.

---

## v0.50.0.1 · Oct 03, 2026 — Hotfix

- **Pushed ships set sail again, including from worktrees.** A Harbor ship departs only on a push event, and for Oh My Pi sessions, which carry no transcript git commands, the only push signal is the server noticing that a branch's commits have left its unpushed list. That check accepted only a branch's configured upstream. A branch with none, which is what `git worktree add -b` creates and what an integration branch usually is, has its commits measured against a same-name remote branch or `origin/main` instead. A push without `-u`, a push to `HEAD:main`, a merge into `main` that was pushed, or a release branch cut from `origin/main`, merged and pushed all emptied the list without a push. The ship stayed docked until a reload dropped it without its departure. A transition now also counts as a push when a remote-tracking ref contains the branch's last listed commit, which still holds after HEAD has moved to the release branch. A reset or branch switch that publishes nothing still emits no push.
- **Worktree pushes are noticed on the next 5-second probe.** For a linked worktree, the server's git-state probe read only the worktree's own git dir, but a push from the worktree only moves refs in the shared common dir. The push waited for the 30-second reconciliation. The probe now also signs the common dir's packed refs, branches and remote-tracking refs; main checkouts keep a byte-identical signature.

Validation: 1525 tests passed, including six new push-transition cases on real repositories (four fail on v0.50.0, and two guard against false pushes after a reset or a local-only merge) and a worktree probe case. `gate:release` clean. On an isolated server with a Claude session in a linked worktree, the transition push reached the WebSocket 0.8 s after `git push origin feat/x`; v0.50.0 saw nothing for 22.5 s, then dropped the commit with no push. Fed into the client Harbor, the ships now go docked, departing, retired; on v0.50.0 they stayed docked.

---

## v0.50.0 — *The Swift Thaw* · Oct 02, 2026

Long working sessions could freeze the village for good: villagers stopped mid-stride, a resize stretched the stale frame, and a reload left only the slate-and-green placeholder until the server was restarted. The freeze had three layers, a server stall that grew with transcript history, a sprite swap that drew a missing image, and a render loop that never restarted after three failed frames, and all three are gone. A full speed pass then made the World, the server and the wire much lighter without changing a single pixel of the look.

- **The village no longer freezes.** Selecting or pinning an Oh My Pi villager whose session had aged past the 120-second active window made the server parse every transcript ever written, synchronously (64.7 s and 6.7 GB for a missing ID, over 150 s for a real resident), so nothing else could be served. Detail lookups now keep verified id-to-path mappings, read only header identities newest-first under a 512-file / 2 MiB cap, remember misses, and parse only the matched transcript: the same real resident resolves in 83 ms on a cold adapter, a missing ID in about 0.18 s and 0.03 ms afterwards. On the client, a villager whose model changed while its new sheet was still loading left a null sprite canvas that every label measurement drew, and three failed frames stopped the loop with nothing to restart it. Sprite profiles now swap as one generation, repeated frame failures retry at 1, 2, 4 and 8 s under one persistent "retrying" notice, overlapping resumes can no longer leave nothing scheduled, fallback preparation can no longer wedge, and Dashboard and context-restore returns reuse retained sprite sources instead of waiting on about 213 refetches. The natural reproduction (a synthetic 30-villager load with model switches, reloads and server restarts) froze 3 of 3 runs before and none after.
- **Lighter frames.** Packed material and occluder geometry was keyed so that it was rebuilt, with synchronous readbacks, on almost every frame; it is now cached per source pair, outline bounds and foot anchors are shared per sheet, and nearby-villager pairs are enumerated once (24× faster at 100 villagers). On the fixed `readme-showcase` simulation (31 villagers across every provider, 1440×900 at DPR 2), mean render time fell from 46.7–50.0 ms to 7.4–8.3 ms on WebGPU (p95 128–151 ms to 16–27 ms; long tasks per 20 s from 95–101 to 16–17) and from 41.2–45.3 ms to 8.1–8.9 ms on WebGL2. On `dense-100-agents` the per-frame update fell from 5.7–6.5 ms to 4.7–5.0 ms.
- **A quieter server.** Oh My Pi passes reuse unchanged transcripts by file identity and reuse the directory topology between 30-second reconciliations: on a real store a warm pass dropped from 155–230 ms and 18–28 MB read to under 2 ms with nothing read. A transcript appended mid-read is retried instead of failing the whole provider pass. Hook signals fold into cached sessions and broadcast at once without rescanning transcripts, git probes share bounded directory snapshots (ref walks per cycle 20 to 1.6, filesystem calls 612 to 441 in the fixture proof), and YAML, HTML, SVG and the web manifest are served gzipped with correct types.
- **Smaller updates, less client work.** WebSocket deltas now patch sessions by identity instead of list position, so an activity reorder no longer rewrites every villager: captured real transitions went from 645.5 KB to 487.3 KB on the wire including the full-snapshot floor (raw state 801 KB to 324 KB). Clients ingest only the sessions that changed while still re-evaluating clock-driven status on every message (100-villager replay: 12,007 to 603 session normalisations, 0.96 to 0.08 ms per message, identical World state). The top bar renders once per frame, spend accounting is incremental, biographies and affinities flush in one transaction (450 writes to 1 in the dense harness), and a closed Activity Panel defers pinned comparisons. Older tabs keep receiving full updates, and a new tab talking to an older server falls back to them.
- **Faster reloads.** The 0.7–1.2 s first-frame terrain bake is persisted with every semantic field in a bounded IndexedDB cache keyed by asset version, configuration, season, snow and frost, and bake revision, and a reload restores it byte for byte. Median reveal on reload: `dense-24-agents` 1.26–1.29 s to 0.70–0.72 s, `readme-showcase` 1.52 s to 0.90–0.94 s, with boot main-thread long tasks cut from 1.1–1.2 s to 0.45–0.55 s. A first-ever boot reveals within about 50 ms of v0.49. WebGL shaders compile as one batch, the first-frame colour reveal no longer blocks the main thread on a GPU readback (4 s in one cold profile), and the renderer, WebGPU and YAML roots are preloaded.
- **The GPU rests when nothing changes.** Each resident backend compares the exact bytes it would send to the GPU with the last presented frame and skips the passes when they match: 30 identical reduced-motion frames went from 120 passes and 2.1 MB of buffer writes to none, pixel-identical. Agent-atlas updates upload only the sampled rectangle of each cell (37.9% of the measured patch bytes were never-sampled padding), glow targets exist only while a frame reads them (about 20 MiB freed at 2400×1704 when unused), and a zero-strength bloom fetch is skipped.
- **Long sessions stay bounded.** Departed sprite tiles are forgotten, the trail cap can evict whole historical villagers, monument selection is cached (60,000 records: 0.97 ms to 0.001 ms per frame), and generated names are stored per identity, so a new name is one 66-byte write instead of a rewrite of the whole history.

Validation: 1519 tests passed; `gate:release`, `verify:render`, `verify:server`, `verify:architecture`, `test:e2e:replay`, `world:validate-buildings`, `world:validate-terrain` and `sprites:validate` clean; WebGPU parity passes on five scenarios plus device loss; all 20 building captures are byte-identical to v0.49.0; restored terrain artifacts match a fresh bake byte for byte across nine season and snow cases; first-frame reveal bands match the synchronous path on Canvas, WebGL2 and WebGPU; frame reuse is pixel-identical on both GPU backends; the freeze reproductions and the forced resume-race and frame-failure scenarios all keep presenting. Before/after figures come from fixed simulations, fixtures and store probes on one machine; live real-session comparisons varied in villager count and are directional only. `scripts/smoke/world-state-bounds.mjs` still fails its pre-existing direct-trail render-cap assertion, unchanged since v0.49.0.

---

## v0.49.0 — *The World-Ash* · Oct 01, 2026

An ancient ash now rises from the northern lagoon, the Portal Gate is cut from the village's own stone, and the small blemishes the eye kept catching are gone: an off-centre gate sign, two awkward wall joins, and fixtures in Command's crowded approach.

- **Yggdrasil on the lagoon islet.** A colossal evergreen world ash (`veg.tree.ash.world`, 240×271, about 2.4× the tall oak) grows on the islet between the Observatory and the Pharos Lighthouse, drawn through the normal tree path: its crown follows the seasons (fresher in spring, deep in winter, never bare), it carries the village's snow like a pine (`ash.world.snow`), leans one texel in the wind and casts a raking shadow. The islet grew to carry it: an authored oval (`scenery.js` `WORLD_TREE.islet`, `inWorldTreeIslet`) that the coast field seeds at sub-tile resolution, so every root stands on grass inside an organic sand ring. The islet stays unreachable and free of generated scenery.
- **A new Portal Gate.** The dark rock heap is replaced by a tall pale-ashlar pointed arch with gold voussoir bands, eleven violet rune glyphs and a swirling vortex, flanked by slate-spired towers on a stepped dais (REST `generate-image-v2` with `building.command` as the style image, palette-snapped to the landmark family; 312×264). The vortex glows every night as a fixture; the runes and crystals light from a new emissive sidecar only with real work, and the work cycle now winds the vortex inward along a two-arm spiral instead of rising in rows. The Portal gains material and surface sidecars, re-authored surface regions and re-anchored lights, pennant and ritual rings; summoned subagents step out at the foot of the dais stairs.
- **A centred gate sign.** The gate towers stood a quarter tile west, which centred the `CLAUDEVILLE` plaque between the drums' full silhouettes but not within the stone visible at the plaque's height (20 texels on the left, 1 on the right). They now stand at −2.33 and 2.41 tiles, leaving 11 texels either side of the plaque and the arch. Both towers rise 8 px so the parapet meets them below the machicolation, and a joint line marks where the gatehouse meets the west drum.
- **The sea tower stands in front of its wall.** Below zoom 1.5, on smaller windows, or whenever a villager came near, the sea tower was drawn in two halves and the back half sorted before the east curtain, so the parapet painted over the drum. It is now always one sprite sorted after the run; `static-prop-depth.test.mjs` guards the order on both prop paths.
- **A clear Command approach.** The rune fountain and the two braziers that stood where villagers crowd in front of Command now form a walk-blocked rune-well shrine on the lawn west of the Archive; the fountain-rim rest seat is gone.
- **One less 404.** Aperture lights fetch `base.rooms.png` only for landmarks that declare a rooms sidecar, so the Portal's new emissive sidecar no longer requests a mask that does not exist.
- **`agents/` is local scratch.** Agent plans, research and handovers no longer ship: the folder is removed from the repository and gitignored, and `check:artifacts` now fails if the ignore rule goes or anything under `agents/` is tracked again. Docs and code comments that linked into it name their plans in plain text instead.

Validation: 1286 tests passed; `gate:release` clean; `verify:render`, `sprites:audit-refresh`, `world:validate-buildings`, `world:validate-terrain` and the gate, surface and room bakes' `--check` clean. `sprites:visual-diff` fails 20/20 on baselines that predate several releases (v0.48.2.2 alone fails them by 28–66 %); against v0.48.2.2 the release's differences are confined to the gate, the sea tower, Command's approach, the Archive lawn, the Portal and the islet, and captures from the maintained server match isolated captures pixel for pixel. PixelLab spend: 71 generations.

---

## v0.48.2.2 · Sep 30, 2026 — Hotfix

- **CI green again: the hook-latency test times the hook, not git's index rebuild.** v0.48.2.1 failed CI on Node 24 (the `SessionStart` hook's median was 200.5 ms and 203.5 ms against the 200 ms budget) although no hook code changed. On a fresh checkout the index's stat data can be stale, so `git status --short` has to re-read the tracked sprites before it answers; the session hook kills it at 150 ms, the refreshed index is never written back, and every timed run cost Node startup plus the whole git timeout. `scripts/tests/agent-hooks.test.mjs` now refreshes the index once (`git update-index -q --refresh`) before timing. The hook itself is unchanged.

Validation: 1285 tests passed; `gate:release` clean. In a fresh clone with a stale index, ten session runs sat at 179–184 ms (Node startup plus the 150 ms git kill); after one refresh they dropped to a 51 ms median.

---

## v0.48.2.1 · Sep 30, 2026 — Hotfix

- **js-yaml 4.3.1 → 4.3.2** (CVE-2026-84375, GHSA-2883-xcg3-v3hh, high): empty mappings in a YAML merge sequence did not count toward `maxTotalMergeKeys`, so a crafted merge could burn CPU without limit. Merged Dependabot PR #9 and refreshed the vendored browser copy at `claudeville/vendor/js-yaml.min.js`, which the dependency bump alone does not touch. 4.3.2 also caps a merge sequence at 100 sources; the sprite manifest parses unchanged.

Validation: 1285 tests passed; `gate:release` and `verify:render` clean; the refreshed vendor file is byte-identical to the npm 4.3.2 `dist/js-yaml.min.js`; a 5,000-source empty merge that the old vendored parser accepted is now rejected (`abnormal merge sequence size`) in Node and in the live page, while ordinary merges and the sprite manifest parse unchanged.

---

## v0.48.2 — *Heralds of Sun and Moon* · Sep 30, 2026

OpenAI's sixth generation reached the gate unannounced. GPT-6 Sol and Luna (Sep 22) and GPT-6.1 Sol (Sep 29) matched no registry row, so every one of them, including OMP's `openai-codex/…` subagents, marched in as a nameless Codex battle-engineer with the `Codex` label and default OpenAI pricing. They now join the celestial guard under their own names.

- **Sol and Luna, sixth generation.** `gpt-6-sol` and `gpt-6.1-sol` wear the radiant sun-warlord armor with the dawn greatblade, labelled `6 Sol` and `6.1 Sol`; `gpt-6-luna` wears the moonlit skirmisher's armor with the crescent saber, labelled `6 Luna`. Each keeps the celestial effort ladder from `low` to `max` in World, Dashboard, and the Activity Panel. Bare, `openai/`-qualified, and `openai-codex/`-qualified IDs all resolve; unknown GPT-6 IDs such as bare `gpt-6` still fall back to the generic Codex identity.
- **Honest prices and context.** Registry revision `2026-09-30`, verified against OpenAI's model pages: GPT-6 Sol $2 input, $10 output, $0.20 cache read, $2.50 cache write per MTok; GPT-6 Luna $0.10, $0.50, $0.01, $0.125; GPT-6.1 Sol $2, $10, $0.10, $2.50. All three carry a 1,050,000-token context window. The static estimate does not apply the >272K-input long-context multipliers.
- **A trap for future rows.** Registry aliases are matched against the normalized model, where dots become hyphens and only `gpt-5-N` is re-dotted, so an alias written in the GPT-5.6 style (`gpt-6.1-sol`) can never match. The new rows use the hyphenated form (`gpt-6-1-sol`), and `docs/design-decisions.md` records the rule.

Validation: 1285 tests passed; `gate:release` (`validate:quick`, integration replay, `verify:server`) and `verify:render` clean; `models:resolve` maps the bare, `openai/`, and `openai-codex/` forms of all three IDs to their rows, with matching server and browser pricing, context, label, and sprite; a reloaded live village shows 16 OMP GPT-6.1 Sol subagents in Sol's armor.

---

## v0.48.1 — *The Keeper's Lamp* · Sep 29, 2026

At night the Lighthouse swept two long fans of light across the sea, yet the lamp that cast them showed only two finger-length wedges at the glass, so the light on the water looked far larger than its source. The lamp now throws its beam through the air as far as it lights the sea.

- **A beam as long as its light on the water.** Each of the lens's two fans has a twin in the air leaving the lantern: the sea fan's own shape (520 px long, widening to 200 px) laid flat at the lamp's height, turning with it at the same 0.45 rad/s. It is translucent silver in the fan's own stepped courses (0.27 near the glass, then 0.18, then a far course stepping down to nothing), on whole pixels and under the lens flash and halo, so the village and the sea stay readable through it. There is still no beam by day or through the dusk settling.
- **Never cropped.** On WebGPU and WebGL2 the lamp's light was clipped to the tower sprite's box; it now draws once, after the tower's occlusion split is released, so the beam reaches as far on every backend as on Canvas.

Validation: 1279 tests passed; `validate:quick`, `verify:render`, `verify:architecture` and `gate:release` clean; headed checks at 23:00 on WebGPU, WebGL2 and Canvas at zoom 1–3 over several headings show each air fan parallel to its sea fan with labels above it, and no beam at 12:00; the lamp's light costs about 0.18 ms a frame.

---

## v0.48.0 — *The Waking Isle* · Sep 29, 2026

The island had its light, but it still told small lies and slept through the day: agents nudged the weather, villagers slid and faced away from their work, the sea was a flat slab, night light fell only on floors, and the wall around the town looked like it came from an older game. This release wakes the whole picture, from the sea at the horizon to the stones of the gate, and moves the world onto WebGPU with HDR highlights.

- **The village keeps its own weather.** Weather, wind, ground wetness, snow and seasons come only from the village's clock and calendar; no agent, push or moment changes the sky, the sea or the grade (a new `smoke:v3-truth` check proves it on every renderer). Rain wets the ground and roofs and dries after; snow lies only after the village's own snowfall, on ground, trees, roofs and the stone wall. Fog, ground haze, lightning, meteor nights and after-rain rainbows follow the same rules.
- **Light that lands.** Lamps, braziers, windows and fires throw stepped, warm pools that climb walls by height and stop at the buildings in front of them. A room lights only when an agent is really working in it, and its window lays a broken, tapering column on the water. The night has a value ladder, so action-needed plates always stay the brightest thing on screen, and fires breathe and climb their own painted flame tongues.
- **A living sea.** Swell sets with lit slopes and troughs, crest clusters around the island, a sun path by day, a golden band at dusk and a moon path at night, cloud shadows and cat's paws on the open sea, rain rings, lapping foam and a drying wet band, shallows you can see into, full-colour mirrors of the harbor, lighthouse and bridge, and ships that sit in the water with their own reflections and wakes. The Lighthouse beam turns in pixel grammar.
- **A town of stone.** The wall, gatehouse and sea tower are rebuilt as one full-stone family: a crenellated curtain wall on the landmarks' own masonry, two round slate-roofed gate towers under a CLAUDEVILLE banner, a sea tower on the rocks and one shared lantern. Buildings open their doors, turn their cranes and bellows, and smoke only while agents work in them; roofs take snow and wet slate; woods grow to forest scale with bare winter trees; the Chronicle dresses the Harbor as releases land, and a verified release sails out from the pier under a gold crown on the peal's first note.
- **Villagers who work and rest.** Bodies walk on whole pixels with honest strides, face their work, strike, tinker, read and gaze with authored work strips, sit on benches, steps and the pier when idle, and queue at Command in the order they started waiting. Crowds walk in loose files instead of stacking, nobody stands on the well, the wall or the gate towers, and the well has moved to a quiet green.
- **A camera that knows the screen.** Shots scale by visible world area, so 5120×1440 gets a true establishing shot with sky room and rests on the panoramic middle tiers; `A` holds on everyone who needs you; glides are one continuous dolly with soft fat-pixel frames in flight and crisp whole-pixel frames at rest.
- **WebGPU, with HDR highlights.** Chromium now renders the world on WebGPU (pixel-identical to WebGL2 within one level, measured cheaper), mounting WebGL2 first and switching live on a cold shader cache; Safari and Firefox stay on WebGL2 and software GPUs get Canvas. On an HDR screen, *Settings → HDR highlights* (Off · Subtle · Full, default Subtle) lets lamps, fires, action-needed marks and release peaks glow above paper white, marks always above flames; P3 screens get richer status hues. A lost GPU recovers without a black frame.
- **Chrome that holds still.** The top bar keeps its layout in every mode, camera controls live in a World dock (*Free · Auto · Ambient*), a call card and pixel tooltips, sidebar busts and faces that read, a *Last 10 min* tape and a session strip, framed in one 9-slice kit, with ultrawide Dashboard columns and calm card transitions.

Validation: 1279 tests passed; `validate:full`, `verify:render`, `verify:server`, `verify:architecture` and `check:artifacts` clean; `smoke:webgpu-parity` 36/36 at ≤ 1 LSB with device loss; `smoke:v3-truth` 225/225 on WebGPU, WebGL2 and Canvas; headed HDR checks on the XDR (headroom 1 → 16 → 1) and the G95C at 5120×1440 (1 → 2.03 → 1); before/after contact sheets at 5120×1440 and DPR 2. Open follow-ups (run gait after the PixelLab reset, a batching and boot-time regression, unrun quiet-host receipts) are in `agents/plans/open-followups.md`.

---

## v0.47.1 — *The Minstrels' Gallery* · Sep 27, 2026

The Town band won, and over a long session it sounded like two tunes: every day piece was the same whistle, lute and marimba over the same arpeggio in A major, and every night piece the same music box and harps in A minor, because the arrangement followed the hour, never the tune. This release keeps one music preset, gives every tune its own players, key and feel, and nearly doubles the book.

- **Three ways to listen.** The SOUND popover is *Off · Signals · Town band*, with one Volume per preset and no mix sliders; the Town band is the default when sound is on, and a profile that listened to the Village now hears the Town band. The Village's sea, weather, wildlife, workshop and thunder layers are retired with their buses; the band already carries the weather, the hour, the village's work and the waiting cadence, and every bell still rings over it. The popover names the tune and its players (`Now · Saltwind Jig · fiddle & concertina`) instead of `loop 2 of 2`, drops its empty rows when sound is off, and `MORE IN SETTINGS` now loads the Settings styles before opening (it used to open an unstyled page).
- **Every tune its own band.** Each piece names its own lead, counter, comp and descant, a feel (straight, lilting or dotted), a comp figure and a key: A, D or E, major by day and minor by night, only keys that hold the bells' pitches. Rain, snow and storm re-dress a tune without swapping its players; night darkens the whole band; the season changes only the closing cadence colour.
- **New players.** A fiddle, a concertina and a hammered dulcimer join the Isle Band.
- **Eight new tunes.** By day *Saltwind Jig* (a 6/8 harbour jig), *Maypole* (a ring-dance waltz), *Shepherd's Hill*, *Tinker's March* and *Greenwood Reel*; by night *Emberwatch*, *Mist Harbor* (a waltz in the fog) and *Owl Lullaby*. The book holds 19 pieces: 11 by day, 8 by night.
- **No déjà vu.** The rotation is a shuffle bag: the whole playlist plays, in a fresh order each round, before any tune comes back.
- **A calibrated mix.** Stems were re-measured for every piece's players, held block chords are levelled by chord size, the bed meter hears the band's reverb so a needs-you call lands in its window over any tune, and the mono fold was re-derived for the narrower band.

Validation: 1183 tests passed; `validate:quick` and `gate:release` clean; the score analyzer holds every invariant across all 19 pieces; the local audio probe (`npm run audio:probe`, re-pointed at Signals and the Town band and re-baselined) passed all 511 checks, including per-piece stems, night darkness, cue margins over every tune, the preset switch, captions and the waiting cadence; the render smoke shows the three-preset popover and the new Now line; the 10/30-minute pressure soak passed.

---

## v0.47.0 — *The Singing Isle* · Sep 27, 2026

ClaudeVille's sound used to lie: it could fail to start, fade out on a busy GPU, ring the wrong bell for an error, stack a dozen chimes for one event, and loop the same tune every half minute. This release rebuilds the audio from the master bus up, so the island sounds like a place, and one bell always means someone needs you.

- **Sound that starts and stays.** The first click starts sound (the very first one opens the presets instead of guessing), a blurred window keeps playing, a hidden tab pauses in place and still wakes for urgent calls, and returning resumes the same piece. Everyone's volume was reset once to a new standard level, with a caption saying so.
- **One ceiling.** A calibrated limiter-only master with separate world, work, music and cue buses; ducks are timed to the note and cancel with their cue; each cue sets its own level from the bed it lands on, so a call is audible over a storm and never blares over a quiet night.
- **The village's voice.** Needs-you is a ship's bell, an error a cracked bell, a rate limit an escapement tick. An unanswered wait climbs a capped reminder ladder, and a soft held note sounds under the Village for as long as someone waits. Outcomes speak in oak, stone, iron and gold, and a burst of events rings once. Captions work with sound off and follow one setting.
- **The island.** A sea with swells, breaking waves, gulls and harbor clinks that steps aside for a bell; gusting wind; rain on roofs, leaves and water; thunder whose distance you can hear; birds by species and hour and a cricket chorus at night; and a day arc that makes night darker and quieter than noon.
- **Workshops at work.** Every building has its own material voice — anvil, parchment, pick, tack and chalk, telescope, rune stone, flag, crates — driven by how busy its agents are, never one sound per tool call, and struck on the drawn hammer blows. Following an agent brings its work forward, the Mine rumbles as the quota fills, and continuous sounds pan and soften with the camera.
- **The Isle Band.** The village's own musicians — lute, harp, upright bass, whistle, marimba, music box and brushes — play every tune, and *The Painted Isle* and the night waltz *Lanternlight* join the book. In Village, music is an occasion: a tune at dawn, noon, dusk and night or when something ships, short fragments between, and silence in rain, at rest or over a long wait. The Town band rotates without déjà-vu, breathes between pieces, hangs on an unresolved cadence while someone waits, drums with the village's work, and re-dresses its tunes for rain and snow. The console chip voice stays one click away.
- **The front door.** A fixed-width sound control opens a SOUND popover: *Off · Signals · Village · Town band*, a volume per preset, what is playing, the mix for the current preset, a test bell and `HUSH FOR 1 HOUR`. `M` toggles sound anywhere. *Signals* is silence until an agent needs you, errors or hits a limit. Settings gain a SOUND section with output (speakers, headphones, mono), tone, quiet hours and *Soften sudden sounds*, and the first time an agent needs you with sound off, a toast offers the bell.

Validation: 1294 tests passed; `validate:full`, `gate:release`, render and lifecycle audio smokes clean; the local audio probe (`npm run audio:probe`, virtual clock) passed all 510 loudness, audibility, timing, honesty and music checks; an audition reel of the before/after scenes was rendered from the shipped code.

---

## v0.46.0 — *The Painted Isle* · Sep 26, 2026

ClaudeVille had plenty of effects but no correct base image: the default renderer never showed the time of day or the weather, the ground was a checkerboard of mis-mapped tiles, three pixel densities stood side by side, and the effect layer was invisible while the labels shouted. This release repairs the picture from the ground up.

- **One light.** One grade (`GradeEvaluator.js`) turns the real clock, weather, moon and season into the whole world's colour on both the WebGL and Canvas renderers. Noon, golden hour, blue hour and night now look different, and rain and storm read at a glance. Night is moonlit rather than grey: grass stays green, stone turns slate-blue, the sea stays blue. Lamps pool as small, warm, stepped rings on the ground, clouds cast world-locked shadows, and low sun throws long violet casts.
- **One pixel grid.** Villagers stand at integer 1:1 (48–75 world px instead of 82–120), trees draw at 1×, and every effect, ring and mark sits on the art-pixel grid; the soft anti-aliased ellipses and glows are gone from the overlay. Bodies share one baked rim and one contact shadow; rings appear only for selection, hover and agents that need you.
- **A baked ground and sea.** The land is one splat bake on a master palette with district yards and worn doorsteps. The coast comes from one continuous field with foam, five depth stops and a stratified cliff, and the island now sits in open sea on every side, with the horizon above its far shore. Inland water is still, with sparse ripple dashes instead of a checker.
- **Coherent architecture.** Archive, Task board, Mine and Forge were re-authored on the Observatory's clean grid, and Command is the hero. Windows light only when someone works inside, including the Harbor and the Lighthouse. Props are fewer and grouped, trees grow in clumps by biome, and the unsourced waterfalls are gone.
- **A calm signal layer.** One attention plate per waiting, errored or rate-limited agent, grouped only with others of the same kind and docked at the frame edge when the agent is out of view. Rate-limited has its own orchid colour instead of the idle blue. District plaques state the exact count of agents routed there (`FORGE │ 8`); routine names appear at closer zoom for the most recent actors, and every label sits on the 8/11 px type grid.
- **Moments with a grammar.** Arrivals rise as a violet column at the gate. Sub-agents fly out as comets and land a few tiles from their parent; their return is captioned `RETURNED`, in stone, never gold. A verified release crowns the Harbor, a failed push leaves a red broken bracket on the jetty, and real tool work strikes small downbeats. Gulls, fireflies, rain, chimney smoke and seasonal drift follow a budget and a static reduced-motion frame.
- **A quieter frame.** The chrome moved to a parchment ink ramp on four flat surfaces, with gold reserved for light. The 48 px top bar has one lit slot for `NEEDS YOU`, `ERROR` and `LIMIT`; the Activity Panel is a character sheet, and the sidebar rows are 44 px. Boot no longer announces every existing session. The Dashboard sits on flat dark ground with one header row per project, a `NOW` column, a portrait on every row, a bell lane of call cards for agents that need you, and a `LAST 10 MIN` observed-call tape that understands every provider's tool names. Sibling repos always get different pennants.
- **Camera.** One motion vocabulary: log-space zoom, a pan at a resting tier, then unhurried 450 ms zoom steps. The follow window uses a critically damped spring, high-DPI screens get a survey tier for the opening and Ambient wide shots, and boot fades in from the sky instead of flashing black.

Validation: 906 tests passed; `validate:full`, `gate:release`, render and server smokes clean; the 10-minute World and 30-minute server pressure soak passed with flat listeners and heap (the 5-minute Chronicle prune now runs as one atomic IndexedDB transaction); a quiet-host soak kept 100 agents at full quality in the survey view; the before/after contact sheet was reviewed and signed off by the maintainer.

---

## v0.45.5 — *The Ranger's Bow* · Sep 10, 2026

DeepSeek Flash used to arrive as a bare-armed rogue that faded next to the other villagers. It now walks in as a hooded forest scout in the Reasoner's teal-runed cloak, and strings a bow as its thinking deepens.

- **Scout to ranger.** `agent.deepseek.flash` was regenerated in pro mode against the Reasoner rig, and two new rungs join it: `agent.deepseek.flash.high` draws a shortbow at high effort, `agent.deepseek.flash.xhigh` carries the longbow at xhigh or max. Each rung ships walk, idle, and a `read` action strip with reviewed emissive rune edging.
- **OMP effort reaches the village.** The OMP adapter now surfaces `thinking_level_change` records as `reasoningEffort`, so every OMP session — not just Codex and Grok — gets effort rings, auras, and the DeepSeek ladder.
- **Ladder policy.** `ModelVisualIdentity` and the server-side presentation select the rung from the effort tier for any row that maps to the Flash sprite; the reported tier, crest, and label stay literal (`max` still reads max). `deepseek-v4-pro` and the Reasoner keep their own sheets.
- **Roster page.** `claudeville/tools/model-roster.html` lists `deepseek-flash` on the full ladder so all three rungs render side by side.

Validation: 903 tests passed, manifest validator and channel audit clean, render and server smokes passed; three live OMP DeepSeek agents at low, high, and max thinking walked the village as scout, shortbow archer, and longbow ranger.

---

## v0.45.4 — *The Open Gate* · Sep 10, 2026

Finished agents no longer haunt the village. A departed villager used to stand as a grey, frozen "DEPARTED" figure for a minute and a half before its walk-out began; now it leaves the moment its session is gone.

- **Departures through the gate.** The instant an agent departs, top-level sessions walk out through the village gate and vanish on arrival, subagents merge back into their parent, and orphans return to the Portal Gate. The ghost tableau survives only as a fallback for a sprite with no exit in flight, so it should never be seen.
- **Sessions that come back.** A session that returns while its villager is still walking turns around where it stands; one that returns after leaving arrives again. Switching into World mode no longer spawns sprites for agents that already left.
- **Unchanged underneath.** The 90-second departed grace still feeds the dashboard, chronicle, and counters; only the visual residency is gone.
- **DeepSeek V4.1 Flash.** The registry recognises `deepseek-flash` with its 1M context and peak-hour rates, the OpenCode adapter reports its context limit, and the legacy DeepSeek V4 Pro, V4 Flash, and Reasoner rows now carry the Flash rates DeepSeek bills them at.
- **Model roster dev page.** `claudeville/tools/model-roster.html` renders every model side by side with its runtime accessories, using the app's own compositor.

Validation: 901 tests passed; on the maintained server a forced departure walked to the gate in about nine seconds with doors open, faded, and was removed, and a session restored mid-walk turned around and resumed.

---

## v0.45.3 — *The Starforged Sovereign* · Sep 09, 2026

Astra now stands apart as the village's heaviest celestial warrior, with a broader silhouette and equipment of her own.

- **Sovereign armor and cape.** Dark gunmetal plate, aged-gold trim, a crowned helmet, and a full violet cape replace Astra's silver armor. Updated walking, idle, reading, and portrait artwork keeps her identity consistent across views.
- **Worldsplitter.** Astra carries a signature halberd at every effort level. Existing effort rings and crests retain their distinctions; the halberd is put away while she reads.
- **Coherent animation.** Repaired rear-facing walking frames preserve the cape, and updated wrist positions keep the weapon attached throughout all eight directions. Luna and the other warriors retain their existing artwork.
- **Reliable sprite repairs.** Targeted direction assembly supports padded exports and explicit reference-frame removal. Manifest updates preserve multiline animation metadata, and frame caches distinguish regenerated poses from their predecessors.

Validation: 899 tests passed, clean sprite audits and browser smoke checks, and exact Canvas/GPU equipment parity across 560 Astra combinations. The separate no-agent building comparison reports 14 mismatches against stored baselines; those baselines were not changed. Visual evidence and production details: `agents/research/astra-epic/` and `agents/plans/lets-make-astra-model-really-epic.md`.

---

## v0.45.2 — *The Lighter Brush* · Sep 08, 2026

The World was never GPU-bound: a headed NVIDIA trace showed the card idle at under a millisecond per frame while Chrome's GPU process spent ~14 ms per commit replaying our own Canvas2D command stream. This release cuts that stream by 75–88 % without changing a pixel of the steady-state village. Plan, evidence, and matched-roster A/B: `agents/plans/claudeville-fps-optimization-plan.md`.

- **One owner per body.** On the resident GPU path the lower Canvas no longer repaints agent bodies, equipment and silhouettes after the GPU frame record is published; the WebGL layer already draws them. Budget and low-zoom impostors draw as one cached stamp each; the rate-limited frozen tint keeps its Canvas owner because no GPU channel carries it.
- **Glyphs and plaques as stamps.** Agent signatures and event silhouettes were rasterized one `fillRect` per pixel every frame (32,000+ per second at 50 agents); they, along with name, compact and chat plaques, now draw from bounded device-scale stamp caches with pixel-snapped placement, released alongside the other shared sprite caches. Fading plaques keep their vector paint so translucent overlaps composite exactly as before.
- **Dead channels stay dead.** The resident path skips the unused PostFx water mask, and the occluder atlas channel is neither painted, uploaded, staged nor cleared while occlusion is off and ground fog is zero; reactivation forces a full occluder upload. Emissive is untouched.
- **Bounded for long sessions.** Wet-reflection stamps gain the same entry/pixel eviction as lantern glows and drop the atmosphere from their key; overlay spatial grids and bubble clusters release every stale member each frame; the WebSocket disconnects even when the app is torn down mid-boot.
- **Shift-D counts the paint.** Per-category lower/upper paint counts appear in the debug overlay and `_lastRenderStats.paintCounts` so backend ownership is observable.

Measured on a headed RTX 5070 Ti at 1245×693 with matched simulator rosters: Canvas2D commands per frame 762/1299/3577 → 429/692/424 (world) and 1734/2597/4263 → 786/898/1092 (overlay) at 24/50/100 agents; renderer JS 4.5/7.2/9.5 → 3.8/5.8/7.6 ms; quality ladder unchanged.

**Not shipped:** dirty-rect uploads for the semantic ground (its mark producers expose no bounds) and dirty-cell coalescing for the agent atlas; the 60-minute headed soak that confirms the hours-old-window slowdown is gone remains to be run.

---

## v0.45.1 — *The Steady Watch* · Sep 08, 2026

- **FPS returns to the header.** A permanent counter beside the village clock shows the World render-loop rate and stays visible as `FPS idle` when rendering is suspended or Dashboard mode is active. Returning to World mode starts a fresh sample.
- **Accurate readings, protected by regression checks.** The first frame establishes the measurement baseline, eliminating the extra frame counted in the initial sample. Tests cover 30, 60, 120, and 144 FPS, slow frames, suspension, and recovery; browser checks guard visibility and mode switching.
- **A simpler status line.** Removed the 5-hour and 7-day quota gauges and percentages from the header.

---

## v0.45.0 — *The Open Door* · Sep 06, 2026

The village becomes more extraordinary by becoming more truthful: bodies whose hands do the work, buildings that open to show who is inside, light that belongs to the architecture, and a frame that steps back until the operator asks for an instrument. Plan and evidence: `agents/plans/claudeville-frontier-visual-plan.md`.

**Instruments**
- Shift-D names every millisecond and every effect: opt-in per-pass GPU timings for `upload`, `occlusion`, `scene`, `bloom`, `present` (one pass per 12 frames in rotation, disjoint samples discarded), atlas accounting split into pinned and evictable bytes, and a measured budget receipt for each optional effect — the shed list prints what was dropped, in which mode, and why. Key order in `EFFECT_BUDGET` is the shedding order; an effect without a measured band is not admitted.
- The sprite manifest gains named animation groups and provenance (`characterId`, `animationGroupId`, `generationSize`) across the roster, a production plan against the live PixelLab balance, and a REST pipeline (`scripts/sprites/pixellab-rest.mjs`, `scripts/sprites/generate-action-strip.mjs`) that works where the MCP mount cannot authenticate.
- OMP sessions now produce a working set (newest canonical paths with read/write and observation time) from real tool arguments; the first-run World Controls tip dismisses on mode switch; the dashboard version no longer synthesizes a Harbor release parade — the parade answers only real release events.

**Read the village**
- A stale worker keeps identity and every primary mark but stops fresh ritual motion and carries a cut-corner last-observed seal; selected copy reads `Last observed 25s ago`, never `Idle 25s`.
- Turn sand replaces progress bars: a three-notch timer beside the selected worker states observed turn age (`2m 18s`), unusually long turns elsewhere get one static notch, and a completed turn briefly states `Last turn 38s` only when the provider reported the duration.
- Hold `B`/READ and routine nameplates yield to short work verbs from the canonical tool classifier (`FORGE` reads `WRITING · 8`); release restores names without touching selection.
- The `A` attention frame is built from the complete action-needed set ranked by real wait age and states the exact excluded count when geometry cannot include everyone; entering focus quiets speech rectangles and duplicate routine names while every primary mark stays.
- One event family, one authored silhouette: edit strike, read page, shell slate, message scroll, incident bracket, child return, release crown, stale seal, turn sand, and per-district seals are shared by Canvas stamps and DOM icons — no family distinguished by colour alone.
- The top bar carries the witness clock (`22:14 NIGHT`, stepped weather glyph, `SIM`/`FIXED` when overridden) and the Sidebar a brass exception shelf (`2 NEED YOU · 1 ERROR · 1 QUOTA`, two oldest names, click to select, hidden at zero).
- The selected building panel renders each fact once — presence, work signal, queue, purpose — through one pure model whose numbers the interior aperture reuses.

**Bodies**
- Sixteen of twenty-four characters carry an authored four-frame `read` action strip — the book opens between both hands, head down, the last frame the legible hold that reduced motion and a stale observation select; the six whose rigs could not land the frames within ±2 px of their feet keep the procedural book, byte-identically; GPU and Canvas resolve the same frames.
- A waiting agent's held palm carries its reason from `waitReason`: an open letter (question), a closed command slip awaiting its seal (approval), or an unrolled plan (plan review); the slip seals only on an observed resolving event, never while the wait is pending, and never from elapsed time.
- Every agent carries a stable signature (pure function of id and family) that survives hero body, compact body, and impostor diamond, so one individual stays followable through zoom.
- Subagent dispatch and return wisps carry a crop of the child's own idle frame plus its signature; bursts fold onto the parent as one miniature with an exact child count and one static receive beat — returned, not succeeded.
- Every character sheet gained an authored portrait crop for the head-and-shoulders view, with the full-body witness (weapons, effort crowns) always beside the name.

**Light**
- One dusk exposure contract allocates motivated light cores-first (window cores, then spill and wet reflection, bloom last) from a small reviewed bucket table; the Lighthouse and Harbor halos stop outranking the work they light.
- The moon changes the night: one `moonFill` scalar from real lunar illumination and cloud transmission selects reviewed night ambient courses, identical in resident, hybrid, and Canvas.
- Rain borrows the lantern's colour: broken source-coloured reflections lie under admitted lights on approved wet materials and contract as rain stops; every effect carries its measured receipt.
- Command's pilot palette ramp quantizes admitted local light to an authored dark/mid/high LUT instead of multiplying toward white — slate stays slate, gold reaches an authored highlight.

**Open door**
- Selecting Command at zoom 2 or closer swaps its front wall for an authored sectional interior: real assigned sessions as identity tokens with their current tool, at most the seat count plus an exact `+N more`, exterior footprint and pathfinding unchanged.
- At night the selected building lights one stable room per real working occupant; leaving work extinguishes only that room, and a waiting agent is not a failed bulb.
- Beside the Mine, an assay bench keeps the last 60 seconds as exact dark-ore and pale-crystal counts with a provenance-aware cost window — counts, never percentages; the transient percent cargo label is gone.
- The Forge stacks workload billets by observed edit calls and keeps a result shelf that stamps only provider-reported command outcomes: intact `exit 0`, cracked `exit 1`, blank while unknown. Codex, Kimi Code, and OpenCode report bounded results; providers without such records carry none, and nothing synthesizes them.
- Selecting a writer reveals one angular ground thread and a double-pencil knot with exact writer counts; the panel's working set becomes four READ/WRITE file tiles with named overlaps behind one exact overflow.
- The task board gains project-coloured plan tabs (`2/7`, `+9 plans`) and a selected chronicle monument a low stone ledger of its last three real milestones; on a confirmed-empty village the Forge banks to an ember and the safety lights stay.

**Broadcast**
- AMBIENT CAM: an explicit, patient broadcast — wide of the active districts, lateral glides to the busiest real work cohort, an earned incident chapter, back to the wide — with factual captions and 20–30 s holds. Any input revokes it until asked for again; nothing re-arms on a timer; reduced motion holds one static overview.
- A rejected push in Ambient earns exactly one Harbor/Watchtower chapter with a held caption and a return to the saved wide; outside Ambient the camera never moves for it.
- Visual accents land on the cue score's real note times — the recovery bracket closes on the first bell, its diamond on the octave, one council notch per gathered member on successive bells — and a muted village gets the same score on the monotonic clock, so nothing waits for sound. BGM thins at the next four-bar boundary when the village rests and states `Working N · Waiting M` beside the music control.
- On request (SCORE), the selected run's last 20 minutes become a badged spatial score over the village: tool glyphs at their semantic buildings, scrubbable cursor, approvals as long brackets, children beside their real parent, unknown time as gaps — one shared pure waterfall with the panel, never a claim that the agent walked there.

**Not shipped:** the authored `wait` held-palm row — four generations across two pilot rigs kept re-drawing the staff into the hand, so waiting agents keep the procedural held pose; six characters are strip-less; 3.3 window light reaching the street was built and cut because its scene-pass apply produced no measurable output (follow-ups OF-009 and OF-010).

---

## v0.44.0 — *The Slatekeeper* · Sep 05, 2026

The task board becomes a readable record of live work, from the village overview down to individual checklist items. This release includes all local work since v0.42.0, including the additions documented under v0.43.0 that were not published separately.

- **A slate board that stays legible.** A new flat slate face replaces the pinned parchment. The same phase-aware chalk checklist stays inside its oak frame at every zoom level, scaling with the building instead of switching to an overflowing plaque. The board follows the selected agent's checklist, then a pinned agent, then the most recently changed available plan.
- **Plans keep their phases and progress.** Claude, Codex, and Oh My Pi checklists now carry up to 64 items through the session pipeline, replacing the 12-item limit that cut longer plans short. OMP phase labels survive parsing and WebSocket updates. The board groups phases in declared order and expands the first unfinished phase; the Activity Panel adds phase disclosures and done/total counts.
- **Real prompts and plans reach the village.** Agent updates now forward prompts, todos, and recorded branches to the UI. Codex reads its latest update_plan and genuine user prompt, with bounded backfill beyond the short summary window. OMP folds todo operations into the current checklist and filters reminder-only user content.
- **The night shift lights the village.** After dusk, building windows and authored light respond to working or tool-pending occupants, fading down when buildings empty. Token-mine carts mix cache-read crystal with fresh-input ore using reported token ratios, with a cache percentage and tooltip when the data is available.
- **Unpushed work has a place and an age.** The harbor ledger lists repository branches by their oldest unpushed commit, with its scan limits disclosed. The command-pond bridge carries up to six branch lanterns with age-based brightness and hover details, sized to remain visible at overview zoom. The first two repository anchorages sit in the northern lagoon.
- **Steadier villagers and complete GPU activity.** Annotation congestion no longer shrinks villager bodies in ordinary fleets. Building rituals, occupancy pennants, mine cargo, and bridge lanterns render in the default WebGL path as well as Canvas. The slate material and atlas were refreshed alongside 20 day/night visual baselines; regression checks cover provider plans, phase counts, consistent chalk rendering across zoom levels, lighting, cargo, and overlay rendering.

---

## v0.43.0 — *The Chalk and the Lantern* · Sep 05, 2026

Four additions that put data the adapters already parsed into the village itself, chosen from a sixty-idea ideation round and its critic debate. Every one renders only real session state and shows nothing when the data is absent.

**The task board comes alive**
- The Claude adapter has always projected the last user prompt and the TodoWrite checklist onto each session, and the Activity Panel's Prompt & Plan section was built to render them — but `AgentManager._sessionToAgentPayload` never mapped the fields, so the section stayed empty for every live session. `lastPrompt`, `todos`, and `gitBranch` now cross the boundary with bounded validation, participate in change detection, and survive WebSocket delta snapshots.
- The selected agent's real checklist is drawn in chalk on the TASK BOARD face: a `done/total` header, strike-through only for completed items, an accent tick for the step in progress, six rows plus an overflow count, zoom-gated and static under reduced motion. With nothing selected, the first pinned agent with todos takes the board; with no todos anywhere, the legacy paper ritual returns. Canvas and WebGL show the same board. Scenario `taskboard-live`.

**Midnight oil**
- After dusk a building's windows, static light sources, and GPU authored emissive are gated by live occupancy: lit only while a working or `tool_pending` villager stands at the building. The old 45% empty-building warmth floor is gone at night, so a dark village with two glowing buildings is the true night shift. Daytime rendering is unchanged; the gate rises in 400 ms and falls in 1.6 s, instantly under reduced motion. Scenario `midnight-oil`.

**Cache ore**
- Token-mine carts haul pale crystal for cache-read tokens against raw ore for fresh input, mixed in the session's real per-beat ratio, with a cumulative fallback and honest absence when a provider reports no cache classes. A DepartureMono `NN% CACHE` label and hover tooltip give the exact figure. The cart rides the existing token-delta ritual — no new loop. Landmark items (mine carts, forge handoffs) now register an overlay-safe scene category, so they render in the resident WebGL path for the first time instead of only under `?renderer=canvas`. Scenario `cache-ore`.

**Stale cargo and the lantern-braid bridge**
- Harbor dock summaries now carry the oldest unpushed commit per repo and branch. The sidebar ledger reads `repo · branch: N commits, oldest 2d`, sorted oldest-first, with the best-effort disclosure (newest 120 commits on the current branch, 7-day repo-watch window) on the header.
- The `bridge.ew` sprite, kept unreferenced since plan 2.8 awaiting an east–west hint, becomes the command-pond plank. `BridgeLanterns.js` hangs one lantern per branch holding unpushed work — capped at six, braided oldest to newest, brightness stepped by age, hover naming the branch and count, night-gated light sources, static under reduced motion. `world:validate-terrain` now checks plank bridge hints. Scenario `stale-cargo`.

Regression coverage: `o2-prompt-plan-mapping`, `c10-taskboard-board`, `c16-night-occupancy-gate`, `w11-cache-ore-ratio`, `o10-stale-cargo-ledger`, `w5-bridge-lanterns`, and the scene-category suite.

---

## v0.42.0 — *The Astral Lens* · Sep 05, 2026

The village becomes clearer to watch and more reliable to act on. This release brings 21 coordinated refinements to rendering, provider state, and the desktop interface, while preserving the local, zero-build runtime.

- **A more coherent pixel world.** Authored oak, pine, and willow canopies replace smooth procedural foliage, with quieter planting around work areas. A restrained material pass separates Terra's cloth and armor, Sonnet's fittings and crystal, and Command's masonry and banners without changing their albedo or adding bloom.
- **Graphics carry the meaning.** GPU ground cues now survive terrain composition, while upper annotations and selected-agent x-ray render once. Relationship and lighting changes refresh cached cues even with reduced motion. Building plaques follow visible sprite bounds, water detail stays attached to the world, and Canvas, GPU, and hit testing share snapped camera coordinates.
- **Steadier motion and clearer crowds.** Important agents and direction changes refresh their GPU poses immediately. Dense groups use compact ordinary bodies and fewer overlapping labels, retaining individual access to selected, hovered, and action-needed agents. Automatic camera framing is less aggressive; explicit zoom remains available. Reduced-motion lookups reuse one subscription as new villagers arrive, and completed image loads release their callbacks. Authored height, shadow strength, and material class zero now retain their intended shader meaning.
- **Provider state you can trust.** Broad account quota pressure no longer marks unrelated sessions as rate-limited. Hooks are scoped to the correct CLI and resolve Codex and Gemini session aliases. Grok follows fresh transcript writes inside old directories. Native lifecycle signals retain their source and certainty; stale approval signals expire instead of lingering indefinitely.
- **Honest freshness and usage.** Failed reads preserve the last good roster and detail for a bounded 60 seconds, with visible age. Missing cost stays unavailable and incomplete totals disclose their coverage. Simulation has separate history, channels, and writer leases, never requests live account usage, and clearly identifies itself as SIMULATED.
- **A more useful desktop interface.** NEEDS YOU is counted separately from ordinary waiting. Status and elapsed text stay readable, long details open in native disclosures without losing focus or text selection, and search understands CLI, model vendor, project, and team. Avatars keep their proportions, repeated tool marks use pixel SVGs, and healthy-empty World shows a compact banner.
- **Stronger visual and runtime evidence.** Added provider, persistence, GPU, motion, and crowd regressions; a seven-provider capture fixture; correctly positioned art studies; and 20 refreshed day/night baselines with repeatable capture quality. The Git-worker queue test waits for bounded completion instead of assuming a fixed machine speed. The long soak measures native retained listeners after pending history writes settle and uses a median RSS baseline while retaining its memory-growth limits. The implementation record includes measured performance tradeoffs and preserves the explicit deferrals for larger rendering experiments.

---

## v0.41.3 — *The Steady Blade* · Sep 05, 2026

Codex villagers now keep their weapons in hand as they walk, idle, and turn. The grip pass introduced for Astra extends across the full Codex roster.

- **Grips follow the animation.** Astra, Sol, Terra, Luna, GPT-5.5 and its heavier armor variants, GPT-5.4, Spark, and the generic Codex engineer use authored wrist positions for all eight directions and ten animation frames. Matching gloves, compact weapon placement, and front/back layering keep swords and tools attached to the hand in both Canvas and GPU rendering.
- **Armor and tools stay intact.** Empty-handed character sheets no longer pass through the old weapon cleanup that erased parts of their hands and armor. GPT-5.4's detached baked wrench is removed precisely before accessories are positioned, so higher-effort crowns sit above the helmet and remain complete. Authored engineer grips also prevent duplicate back-layer wrenches.
- **Visual regression coverage.** Equipment capture covers the full roster, every animation frame, and optional Canvas/GPU comparison. Regression checks cover wrist placement, equipment layering, armor preservation, and cleanup before crown placement.

---

## v0.41.2 — *The Astral Vanguard* · Sep 05, 2026

GPT-6 Astra joins the village as a silver-armored star knight, with a violet constellation cape and equipment that grows with reasoning effort.

**Astra identity and current-turn detection**
- `gpt-6-astra`, including normalized and provider-qualified forms, resolves to its own mythic, deliberate model class instead of the generic Codex fallback. World, Dashboard, and Activity Panel share the `6 Astra` label and violet accents. Bare `gpt-6` and `astra` remain unknown rather than guessing an identity.
- Codex now takes model and reasoning effort from the latest `turn_context`, overriding inherited session metadata. File-aware caching follows appended turns and file replacement, including model changes buried beyond the normal transcript tail. Switching to Astra no longer leaves an agent wearing its previous model's identity.
- Registry revision `2026-09-05`: a 1,050,000-token context window and standard per-MTok rates of $10 input, $50 output, $1 cache read, and $12.50 cache write, verified against [OpenAI's Astra model page](https://developers.openai.com/api/docs/models/gpt-6-astra). Estimates retain the existing static pricing policy; long-context and service-tier multipliers are not applied.

**A star knight and six effort tiers**
- New PixelLab pro character `agent.codex.gpt6astra`: polished silver plate, a star-crested helmet, pale cyan visor, and violet cape. Its 736×920 sheet includes all eight directions, six walk frames, and four breathing-idle frames. Dashboard's procedural fallback gains a four-point star insignia. Sprite asset version `2026-09-05-astra-v1`.
- Existing runtime weapons provide the progression: low carries a crescent saber, medium a runeblade, high a dawnblade, and xhigh/max/ultra a polearm. Lower tiers show floor rings; the upper tiers have distinct crests. `max` stays separate from `xhigh`, and missing effort uses the light saber without an effort marker. Astra's baked armor remains visible under every loadout.
- Regression coverage checks registry identity, effort equipment, and live Codex model changes. The equipment capture script now includes Astra, max, and ultra across every direction and representative animation poses.

---

## v0.41.1 — *The Evening Gate* · Sep 03, 2026

Finished villagers leave town instead of haunting it. The gate walk was always there; nothing was ever telling it to start.

**Departures run on their own clock**
- `AgentManager` evicted departed villagers only inside `handleWebSocketMessage`, but `broadcastUpdate()` returns early when the payload signature is unchanged — so broadcasts stop the instant the last session goes quiet, which is exactly when the last villagers should be leaving. Their grace never expired and they stood frozen and grey until the page was reloaded; a later session would then flush the whole backlog out at once. The lifecycle now lives in `_sweepDepartedAgents()` and `startDepartureSweep()` re-checks it every 15 seconds regardless of traffic. A timer sweep only expires villagers that are already departed — only a roster update can mark a live one as departed.
- `DEPARTED_AGENT_GRACE_MS` drops from 10 minutes to 90 seconds. With the server's unchanged 2-minute `ACTIVE_THRESHOLD_MS`, a finished agent now walks out through the village gate roughly three and a half minutes after its last activity instead of twelve. A short fan-out is still readable after it finishes; it no longer outlives your interest in it.
- `AgentManager.stop()` clears the sweep and unsubscribes the two `chronicle:milestone` listeners the manager had been holding for the life of the page. `App` starts the sweep on construction and stops it in teardown.

---

## v0.41.0 — *The Vermilion Order* · Sep 02, 2026

Two warrior-monks from z.AI join the village. GLM 5.3 and GLM 5.3 Flash arrive through Oh My Pi and are now recognised, priced, and drawn as their own family instead of falling through to Claude rates and a generic sprite.

**z.AI GLM identity**
- New registry family `zai` with rows `zai.glm-5-3` (label *GLM 5.3*, short *GLM*, apex tier, deliberate) and `zai.glm-5-3-flash` (*GLM 5.3 Flash* / *GLM Flash*, swift tier, quick), plus a `defaults.zai` fallback for future `glm-*` strings. Both carry a 1,000,000-token context window. Rates per MTok — GLM 5.3: $1.40 in / $4.40 out / $0.26 cache read; Flash: $0.15 / $0.50 / $0.03 — taken from omp's bundled `classes/glm.kdl` cost table and cross-checked against per-message `usage.cost` in real transcripts (verified 2026-09-02). Registry revision `2026-09-02`.
- OMP sessions keep `provider: 'omp'`; the `zai/glm-*` model string now resolves the `zai` pricing family in both resolvers, the presentation identity, and the server's `sessionPresentation`, so the Dashboard cost estimate, Activity Panel context bar, and burn-rate tooltips are correct. Without the new `pricingProvider` branch these sessions were billed at Claude Sonnet rates.
- House palette: `zai` takes vermilion (`#ff7a55` badge, `#ffa585` trim), the one warm hue no status or incident colour uses. Sidebar icon `Z`, label `z.AI`, home building Archive, familiar-mote glyph a monk's hexagon, GPU material `fabric`, and a distinct bell voicing.

**Two new character sheets**
- `agent.zai.glm` — the grandmaster: shaved head, vermilion martial robe, peach sash, jade prayer beads (the beads are the authored emissive source). `agent.zai.flash` — the acolyte: sleeveless tunic, peach headband, fists up. Both are PixelLab pro 8-direction rigs with walk and breathing-idle rows, new `zai` palette family in both mirrors, and authored material/emissive/occluder sidecars. Asset version `glm-monks-v1`.
- `generate-character-mcp.mjs` now centres frames that are smaller than the 92px cell: PixelLab's `create_character` takes `size` instead of `image_size` and pro mode returns frames at exactly that size instead of a ~40% padded canvas. Runbook, PixelLab reference, and the `sprite-character` skill say so.
- `npm run models:resolve -- omp <model>` checks the sprite the presentation actually renders, so source-adapter providers (`omp`, `opencode`) no longer fail the sheet check for every model.

---

## v0.40.0.2 · Sep 02, 2026 — Hotfix

- **Hook timing test bounded by the real contract.** `agent-hooks.test.mjs` asserted every hook run under 200 ms; a `session` run that spawns `git status` took 203 ms on a shared CI runner. Each run must now stay under 500 ms (half the 1 s `timeout` in `.claude/settings.json`) and the median over ten runs under 200 ms, so a regression still surfaces before hooks start being killed without failing on runner jitter.

---

## v0.40.0.1 · Sep 02, 2026 — Hotfix

- **Node floor is now 22.7.** The first honest CI run (v0.40.0) was green on Node 24 and red on Node 18: the browser code is `.js` ES modules, and Node only detects that syntax unflagged from 22.7, so `node --check` and the unit suite both fail on 18 (verified with a real Node 18.20.8 binary — `ModelVisualIdentity.js` is loaded as CommonJS). `engines.node` is `>=22.7.0`, CI runs 22.x and 24.x, and the README badge and prerequisites say so. Node 20 is end-of-life; `server.js` itself still runs on older Node, but the repository's checks do not.

---

## v0.40.0 — *The Scriptorium* · Sep 02, 2026

The village's own scribes get a proper workshop, and the river gets a real bridge. Most of this release is invisible at a glance and load-bearing for every agent working on the repository: one source of truth for models, verification a machine can run, docs that match the code, and a CI badge that finally tells the truth. Plan and evidence: `agents/plans/claudeville-agentic-dx-plan.md`.

**The central river footbridge, reforged**
- The 5×5 pontoon deck becomes a 3×3 arched footbridge over a local river narrows (x 15–21, rows 23–25), drawn at native 1× from a new civic sprite (`bridge.landmark.civic.ns`) with stone abutments, oak deck, and post lanterns baked in. The procedural fallback deck, the shadow ribbon, the fake pier foam, the floating accent props, and the elderwood style are removed; the lily pond returns to four tiles beside the north abutment.
- Agents cross *behind* the near rail: the sprite's camera-side handrail is redrawn as six clipped Y-sorted slices, and sprites (with everything anchored to them) rise along the arch while the depth sort keeps their ground Y.
- The avenue runs straight down column 18 through the deck. The Task Board moves to (23,33) with its slots, the chronicler landmark, and the production-row and bridge roads rerouted so its roof no longer overlaps the bridge foot. Bank props (boulders, flowers, lantern, banner, scenic rail points) hug the abutments and vegetation exclusion tightens to the deck. Asset version `footbridge-v1`.

**CI was red on every push since August 25**
- The workflow never installed dev dependencies, so the last step of `validate:quick` failed on `js-yaml` for every release from v0.34.0 to v0.39.1. CI now runs `npm ci` and `validate:full` (quick checks, the integration replay, the isolated server smokes, world and sprite validators) on Node 18 and 24.

**One model registry**
- `claudeville/src/config/models.json` is the canonical table for pricing, context window, mood tier, label, sprite, palette, and colours. `npm run models:generate` emits `models.generated.js` (browser/ESM) and `models.generated.cjs` (server/CJS) from one resolver template; `npm run models:check` fails `validate:quick` on drift. `model-pricing.json` and the hand-mirrored tables in `TokenUsage.js` are gone; the server's `modelIdentity` and the browser's `getModelVisualIdentity` read the same rows, and `mythos-*` models now resolve to the Fable identity instead of falling through to Sonnet.
- `npm run models:resolve -- <provider> <model>` prints how a model resolves on both sides (pricing, context window, label, sprite, manifest entry, sheet dimensions) and exits non-zero on any disagreement; `model-registry.test.mjs` checks every row in both directions against the sprite manifest.
- The burn-rate tooltips read the pricing revision from `TokenUsage.rateRevision` instead of four hard-coded dates.

**Verification an agent can run**
- `npm run verify:render` boots an isolated server on an ephemeral port with a temporary HOME, drives `?sim=1` through World, Dashboard, selection and the Activity Panel with Playwright, and writes `world.png`, `dashboard.png`, `panel.png`, and `diagnostics.json` to a temp directory. `npm run verify:server` composes the boot, security, and fatal smokes; `npm run verify:architecture` checks layers, adapter registration, port binding, the `position: fixed` allowlist, and root-doc parity. None of them touch port 4000.
- `test:unit` is the fast loop again (~5 s): the 20-second pipeline replay moved to `npm run test:integration`, which `gate:release` runs once. A session payload contract test asserts every client-consumed field over HTTP and the WebSocket `init` frame. `CLAUDEVILLE_TEST_TMPDIR` redirects every test and smoke fixture for sandboxes that cannot write to the default temp directory.

**Skills, hooks, release tooling**
- New Claude Code skills: `add-model`, `add-provider`, `sprite-character`, `release` (manual invocation only), `verify-ui`; `verify-architecture` and `verify-server` are rewritten as routers to the scripts above and no longer assert a CORS header the server never sent or ask agents to start port 4000.
- `.claude/settings.json` hooks: a `PreToolUse` guard blocks the destructive git and process-killing commands `AGENTS.md` forbids, `PostToolUse` runs `node --check` on edited JavaScript, `SessionStart` prints the checkout status. An opt-in `ingest` mode (`CLAUDEVILLE_DOGFOOD_HOOKS=1`) forwards redacted tool lifecycle events to `/api/ingest/hook`.
- `scripts/release/prepare.mjs` validates the top changelog entry, bumps `package.json` and the top-bar version (`v<major>.<minor>`), extracts release notes, and prints the exact `gh release` command; `release:verify` runs inside `gate:release`. `scripts/agents/check-artifacts.mjs` keeps `agents/README.md` and the plan status lines in sync.

**Docs that match the code**
- `AGENTS.md`/`CLAUDE.md` shrink to ~700 words with a project map that includes skills, hooks, Codex config, the model registry, tests, and CI; release mechanics move to `CONTRIBUTING.md`. `claudeville/CLAUDE.md` keeps invariants and links owners. The provider/model runbook, the sprite runbook (`generationSize` per character, one canonical "Add One Character" procedure), the test and smoke catalogues, and `docs/README.md` are rewritten against the current tree; stale claims (a deleted minimap, a nonexistent `upstream` remote, a machine-specific path, an unlisted `/api/changelog`) are gone.

---

## v0.39.1 — *Titan Tides* · Sep 02, 2026

The harbor stops drowning in skiffs. Unpushed commits still sail, but a busy repo now sails as a fleet of titans moored at its own stretch of coast.

**Titan-class commit ships**
- A repo branch holding five or more unpushed commits no longer shows one ship per commit. The fleet consolidates into `ceil(n / 50)` balanced stack ships on a 5 / 10 / 20 / 30 / 40 / 50-class hull ladder; each hull badges its exact count (`29x` + `28x` for 57; the buoy label carries the fleet total). Two new hulls — `prop.harborShip.stack40` and `prop.harborShip.stack50` — carry the 40 and 50 tiers; the 20 tier reuses the 20–30 flagship art. Failed, rejected, cancelled, untethered, and detached-HEAD commits keep their own ship so trouble stays visible.
- Hidden pack members inherit their titan's position, so a push still launches the whole fleet from where you saw it, and the titan sails out as one hull instead of a fifty-skiff procession. Small fleets (under five) keep the lead-hull-and-skiffs look.

**Home Waters moved to the coast**
- Repo anchorages leave the harbor basin and spread along the whole east coast — ten named slots (Beacon Shoal, River Mouth, Pharos Reach, Southern Strand, North Shoal, Reed Point, Far North Sea, Wall Tower Bank, Pharos Bank, Strand Shallows) filled alternately north and south of the Harbor Master so even a few repos already line the shore.
- Each repo's commit ships now dock beside **its own buoy**: the buoy, its name-and-count label, and the fleet share one slot allocated in harbor state, so a glance answers "whose ships are those". The Commit Lagoon becomes the overflow anchorage for repos beyond the ten slots (plus the `+N` chip), and the lighthouse pulses for unpushed commits anywhere in home waters.

---

## v0.39.0.1 · Sep 02, 2026 — Hotfix

- **The FPS counter is back on the brand line.** v0.38 demoted it to a danger-only chip with the honest percentiles in Settings → Health; the maintainer wants the live number always visible next to LIVE and the version, so it is. The danger styling below 25 FPS and the Settings detail both stay.
- Corrected the v0.39.0 notes below: the cliff-reflection blackout fix is verified by the render-stage recovery observed live and the reflection bake smoke, not by the GPU lifecycle tests (those pin the unrelated suspend/resume VBO bug from v0.38).

---

## v0.39.0 — *The Chronicler's Tide* · Sep 02, 2026

Wave 4 of *The Commander's Map*: composition and depth. The village learns to remember its days, show its causes, and sit in its sea.

**The Chronicle becomes a day ledger**
- Prev / next / today controls walk the village's history; a failed read keeps your place. Forty same-minute arrivals fold into one `arrivals ×40` row — folding now groups the whole minute by kind, not just adjacent rows, so interleaved events cannot escape it. Per-project subtotals count every raw event beneath the folded view.
- New event kinds label themselves: the ledger derives its labels from the kind, so the forge events below appeared without a single ledger edit.

**The execution tree**
- A Claude session with subagents shows its real hierarchy — primary, subagents, tasks — with `3/5 children done` counts read server-side from the CLI's own task store and marked `exact`. Other providers show honest counts marked `inferred`, and a child that disappears is unknown, never silently "done". `/api/tasks` stays a loopback diagnostic; the browser never fetches it.

**The causal waterfall**
- A collapsed panel section draws the last twenty minutes as proportional bars: turns, permission waits, tools with durations and exit codes, retries, child activity. Long silences dominate the picture — a stall between two timestamp-only events is a stall row, not a stretched tool bar. Secrets in tool commands are redacted by the same rule the blocked banner uses.

**The forge speaks of pull requests**
- `gh pr create`, issue and release outcomes already sitting in transcripts become chronicle events with their real URLs, marked `inferred` — parse-only, no subprocess, no network, secrets scrubbed, bounded per project.

**The island sits in its sea**
- A quantised, palette-safe reflection of the cliff face rests on the water below the island, and the hard island/sea seam is now a stepped, dithered waterline using the same four-cell pattern as the GPU wetness shader. Both are static under reduced motion. A generated distant-shore horizon band was built, measured (0.15 parallax, seamless tiling on both render paths) — and cut on maintainer review: against the flat day sky it read as a detached skyline, and the village is better without it.

**Fixed while shipping**
- A dropped constant in the execution-tree work briefly broke six AgentManager suites; restored.
- The cliff reflection referenced an undeclared variable, blacking out the world canvas; fixed, verified by the live render-stage recovery and the reflection bake smoke. (The GPU suspend/resume lifecycle tests added in the same pass pin a different, earlier VBO bug.)
- `orderedDither4` gained direct coverage: determinism, full bucket set, GPU-formula parity, negative and large coordinates.

---

## v0.38.0 — *The Commander's Map* · Sep 02, 2026

The village told the truth about *state*; it did not yet tell the operator *why*, *how much*, or *where the light went*. This release spends on those three questions, in that order: correct money, actionable signal, and the lighting the project already paid for delivered to the renderer operators actually run.

**Money you can act on**
- **Every current Anthropic model now has a real rate.** Fable and Opus 5 sessions were silently priced at the Sonnet-class default — wrong by roughly 3x in both directions. The pricing table is now revisioned and ordered most-specific-first, verified against the first-party pricing page, including Fable 5.1's unusual $0.25/MTok cache-read rate (0.025x, where every other model uses 0.1x).
- **Provenance on every figure.** Costs carry `source` (provider-reported vs estimate), the matched rate, the table revision, and an `unknownModel` flag. Estimates print `~`; a model the table does not know shows a `default rate` badge instead of a confident number. Claude sessions prefer the CLI's own `totalCostUSD` when present.

**Signal the operator can act on**
- **The adapters stopped ignoring what the CLIs already write.** Claude transcripts now project provider cost, lines added/removed, last-turn duration, the prompt being answered, the todo list, git branch, hook errors and model/effort history. Codex rollouts now project tool durations, exit codes, changed files and approval policy — a full-auto session can no longer show a false "needs approval", and an Esc-aborted call no longer becomes a phantom blocker.
- **Every provider has a turn state.** Kimi Code, OpenCode and OMP now derive turn state through the same machinery as Claude and Codex instead of falling back to file-mtime guessing that flipped generating agents to "idle".
- **Time in state, everywhere.** "Working for 4m12s", "Waiting on you for 38s" next to every status pill, in the sidebar, the Dashboard and the panel — patched once a second with zero node creation.
- **Working set and collision advisory.** Each agent lists the files it recently read or wrote; two live agents writing the same file in one project raise an `OVERLAP` advisory on both rows. Parallel agents most dangerously *succeed incompatibly* — now you see it coming.
- **An exact permission inbox, opt-in.** `POST /api/ingest/hook` (loopback-only, in-memory only, capped, expiring) lets a one-line CLI hook stanza name a blocked prompt within half a second, with a `HOOK` provenance chip. Verified payload mappings for Claude Code, Codex CLI and Gemini CLI are documented; without hooks, nothing changes. No approve button — the terminal remains the only place to answer.
- **Identity truth.** Long-running Claude main sessions no longer degrade into `team-member`; subagents report `sub-agent` plus their kind. Grok, OpenCode, OMP and Kimi stopped re-reading history on every pass, and the git branch lookup no longer spawns synchronous processes on the hot path.

**Light that reaches the screen**
- **The quality ladder reaches FULL in seconds, not half a minute.** Boot-time texture uploads were read as sustained overload, so the WebGL2 world sat at MINIMAL (4 lights, no bloom, no occlusion) for up to 29 s. With elapsed-time budgets, rolling-median scoring and upload grace, the reference machine reaches FULL within 2 s and holds it.
- **The GPU world caught up with the Canvas one.** Building sun shadows, the haze field, cloud shadows, water shimmer, and the entire fauna and harbor layer now appear on the WebGL2 path every operator runs — previously they were drawn under the opaque GPU island and simply never seen.
- **Attention is the brightest light in the village.** Agents that need you, errored agents and quota stops each cast their own protected light pool (light budget raised 16 → 32), readable at overview zoom where nameplates are not.
- **Quieter crowds, honest labels.** Plaques hold a constant screen size instead of growing to 450 px at zoom 3; dense clusters fold routine names into the building's occupancy chip while every needs-you, errored or rate-limited agent keeps its name.
- **A leaner frame.** The GPU lane allocates nothing per frame: one vertex buffer upload, reused batches, cached light ranking, incremental texture accounting with honest resident-vs-cap diagnostics.

**The chrome as an instrument**
- **Exception-first Dashboard.** Dense project rows — status with age, provenance, model, current tool, blocker, working set, tokens, cost — with needs-you rows first, filter chips, sticky headers and one in-place expansion. The same detail is no longer rendered twice on screen.
- **Operations-first Activity Panel.** Current Tool, Tool History, Messages, Cost & Tokens, prompt and todos, and the working set come first; the village flavour collapses into an "IN THE VILLAGE" group. Mood hides when empty; bonds render only with evidence.
- **Type you can read.** A hard 10 px floor for the display face (fourteen sub-floor sizes fixed), Departure Mono at 12-13 px for data, and no inline font sizing left in the app shell.
- **Paths keep their filename.** Tool rows end with the file, not `/Users/…/shar…`; home directories never reach the DOM; full paths on hover.
- **A real Settings & Health surface.** Editable controls, a per-provider watchtower roster, storage ledger, the pricing table revision, and frame p50/p95 health — where the FPS number now lives, appearing in the top bar only when it is in trouble.
- **Keyboard-first.** `/` or `Ctrl/Cmd+K` focuses search; arrows walk the roster; Enter selects and follows; Escape unwinds. Every text token now meets 4.5:1 contrast, enforced by a smoke test, and the raw Tailwind palette is gone from the tokens.

**Fixed while shipping**
- The first-run hint and World Controls popover no longer cover the Activity Panel; the boot status line leaves once the village is live; the empty world shows one card, not two; the first toast is a framed toast.
- Layer hygiene: verified-outcome helpers moved into the domain layer; README, cache figures and plan statuses say what the code does.

---

## v0.37.0 — *The Thaw* · Sep 01, 2026

The village had frozen solid. Not the picture — that still ran at sixty frames — but the ground beneath it: the server spent ninety-three percent of its life locked inside a synchronous filesystem scan, and every request for a stylesheet, a sprite or a session queued behind it. The thaw is measurable. A static file that took 36.9 seconds to arrive now takes 0.26.

**The village was frozen, and the FPS counter never mentioned it**
- **Ninety-three percent of wall time, blocked.** Probing a 156-line stylesheet returned in 18.195 s with a TCP connect of 0.0003 s — the socket was accepted instantly and the handler simply could not run. Over 450 s of continuous sampling the server was unavailable for roughly 418 s, in stalls of 10-37 s separated by three-second windows. That, not rendering, was the 20-30 second dark screen.
- **One watchtower was reading a gigabyte every two seconds.** The `omp` adapter applied its two-minute activity cutoff *after* parsing, so every pass read 941 MB and ran 158,551 `JSON.parse` calls across all 338 historical transcripts — to surface the two that were actually active, totalling 581 KB. A control run with the threshold set to zero, where no file can possibly qualify, still read 941,756,247 bytes and returned nothing. It now stats and rejects before opening: **3,840 ms → 42 ms, 941 MB → 3.8 MB, 158,551 parses → 459**, and a threshold of zero opens no files at all.
- **This is why it got worse over time.** The cost scaled with total history rather than with activity, so every session you ever ran made the next boot slower.

**One scan, not two**
- **A cache that was born expired.** The session list was stamped with the time captured when a scan *started*, so a ten-second scan against a two-second TTL was already eight seconds stale the moment it was stored. A non-forced call issued immediately after a completed scan was measured at 9,804 ms — a full rescan. It is now stamped at completion: **the same call is 0.002 ms.**
- **Two paths that each scanned twice.** A directory event scheduled a refresh *and* a broadcast, and the thirty-second reconciliation forced a scan and then broadcast one; in both cases the second pass missed the expired cache and scanned again. A monotonic dirty generation, an in-flight guard and duration-derived backoff now produce one collection per generation.
- **Invalidation stopped being a blunt instrument.** A dirty mark naming a single provider cleared the entire all-provider list. Scoping it means one chatty provider no longer forces every adapter to rescan.
- **Codex stopped reading the same file three times.** Each active rollout was read at 50, then 500, then 5,000 lines, and growing a cached window discarded the previous read. One shared scan context now serves all three consumers: **35 opens → 9, 105 MB → 56 MB, 23 tail parses → 9** for nine rollouts. The 5,000-record git window is unchanged, so no event is lost.

**Lighter words on the wire**
- **A snapshot that was 96% duplication.** The sessions payload had grown to 859,135 bytes, of which 828,493 were git events — 974 rows carrying just 90 unique event IDs. Unique events are now sent once in a payload-level table and referenced by id, then rehydrated at the single client ingestion funnel, so all thirteen consumers still receive exactly the array they always did. **859,135 B → 149,268 B**, and 7,153 B on the wire once gzipped.
- **Responses are compressed.** JSON, JavaScript and CSS now negotiate gzip; already-compressed sprites and fonts are left alone.
- **A reload stops re-downloading the app.** No validator existed, so every load pulled all 141 modules again — at least 3.94 MB across 154 requests. Static files now carry a strong SHA-256 ETag, memoised per edit, and honour `If-None-Match`; unchanged modules return **304 with an empty body**. A content hash rather than mtime-and-size, because a same-size edit inside one filesystem tick would otherwise serve a stale module and cost someone an afternoon.
- **Boot stopped fetching everything twice.** A REST snapshot and an immediate WebSocket frame carried the same data, roughly 1.72 MB per boot. The socket is now the normal bootstrap; REST remains the fallback.

**A shorter walk to first light**
- **The village no longer waits for twenty-one strangers.** All 21 character sheets loaded before first paint regardless of who was present — 7.76 MiB across 242 requests. Boot now loads the resident cast and fetches the rest on arrival, taking a typical two-to-three agent session to roughly **1.8-2.1 MiB**. A late arrival appears a frame after its sheet lands; it never flashes placeholder art.
- **Less blocking in the head.** Dashboard, activity-panel and modal stylesheets are loaded when their surface is first shown, and `js-yaml` now loads with the manifest that needs it: **123,888 B → 50,984 B** of render-blocking CSS. Audio, the chronicle UI and the debug overlay are deferred behind dynamic imports; targeted `modulepreload` hints flatten the seven-level dependency waterfall.
- **Mode switching stays instant.** Deferring the Dashboard *module* left the panel blank for ~390 ms after a click, so it is fetched concurrently with the renderer module and joined before boot reports ready — deferred bytes, not a deferred switch.

**Frames stop paying for what you cannot see**
- **The harbour stopped rebuilding its own history.** Two thousand retained ships cost 2.21 ms mean and 4.32 ms p95 every frame to emit ten drawables. Packed frames are now cached and only representatives are enumerated: **27.765 ms → 0.006 ms** in an isolated 2,000-ship pass, with the same 84 drawables, stacks, positions and animations.
- **Overlay layout culls first.** Name and bubble placement was worst-case `O(A²)` and ran *before* viewport culling. It now culls to a 420 px apron and buckets spatially above 32 visible agents: at 100 agents, **0.161 ms → 0.029 ms mean, 0.244 ms → 0.056 ms p95**. A 200-layout randomised harness confirms identical slots, suppression and merge representatives.
- **The frame path stopped allocating.** Depth wrappers, closures, diagnostics, arrays, Maps and Sets were rebuilt every frame, and structural diagnostics were computed even with the debug overlay off: **1,778 allocations per frame → 0**. The overlay shows everything it always did when enabled.
- **A narrow idle path.** A genuinely static reduced-motion scene stops redrawing, gated on a long list of conditions — no camera movement, no transition, no weather change, no pending work. Off-screen agents still simulate in full: routing, waypoints, dwell timers, visit reservations and gate transit are load-bearing, and culling them would make agents teleport when scrolled into view. Only particle emission is skipped beyond the apron.
- **The sidebar patches instead of rebuilding.** It replaced its entire tree on every update — up to 5,520 element creations per minute with twenty agents, destroying scroll position and selection each time. A steady-state update now creates **zero nodes**, matching the dashboard cards, and preserves scroll, focus and selection.

**Honest instruments**
- **The frame counter stopped flattering itself.** Displayed FPS was a 500 ms average of animation-frame callbacks: structurally incapable of showing p95 hitches, GC pauses, long tasks or dropped frames — which is exactly how a village could feel slower while reporting sixty. Frame-time p50/p95/p99, over-budget and long-frame counters now sit alongside it, on preallocated typed-array rings that allocate nothing per frame.
- **The loudest adapter was invisible.** `omp` was the only available adapter without `getPerfStats`, so it never appeared in `/api/perf` despite being 98.42% of all parsed lines — anyone ranking cost there would have studied the small adapters and missed the culprit entirely. It now reports discovery, stats, skips, opens, bytes, parsed lines and pass duration.

**Measured after**
- Static asset worst case **36.9 s → 0.26 s**, with no multi-second stall across 100 samples.
- Event-loop delay p99 **~370 ms → 22 ms**.
- Broadcast **3,313 ms → 1 ms**; its session stage was 99.97% of that.
- Full registry scan **10,186 ms → 533 ms** cold, and 0.002 ms when cached.
- Sustained tail read rate **202 MB/s → 36 MB/s**.
- 542 unit tests and 11 smoke suites green, including the end-to-end WebSocket delta replay and the browser UI pass.

---

## v0.36.0.1 · Aug 31, 2026 — Hotfix

- **Dense villages hold the display refresh rate.** Animated agents now update only their changed albedo, material, and emissive atlas cells instead of replacing the complete packed texture. The 30-agent browser profile dropped from roughly 171 ms to 8.8 ms at the median, while the live village sustained about 65 FPS and regularly exceeded 100 FPS without shedding visual detail.
- **Atlas channel pages stay resident.** Atlas-sourced landmarks now keep one page-scoped material/emissive source identity, eliminating repeated full-page uploads and incorrect sidecar sampling at atlas UV coordinates.
- **The top bar is quieter.** Redundant alert-status segments were removed; the shared village counts and existing attention navigation remain authoritative.

---

## v0.36.0 — *The Common Clock* · Aug 31, 2026

The village stops disagreeing with itself. One vocabulary for its own state, one clock for its motion, one measurement for its cost — and celebrations it has actually earned.

**Every surface tells the same truth**
- **One attention vocabulary.** A new `SignalLedger` is the single classifier for needs-you, errors, quota, watchlist, working and quiet. `World.getStats()` previously counted errored agents separately while *excluding* them from the attention total, so the NEEDS YOU badge disagreed with the attention service about who needs a person. Errored agents now count, every legacy key is preserved, and `AttentionService.list()` keeps its longest-waiting-first traversal exactly.
- **The Dashboard stops calling paused work a failure.** The project health strip incremented the *error* counter for rate-limited and waiting-on-user agents, painting an agent awaiting your approval as a crash. Six honest buckets now sit in a stable order, the health bar matches, and the red edge flash is reserved for a genuine error.
- **Four labelled counts in the top bar.** Needs you, Errors, Quota and Watchlist each carry a text and accessible label instead of one number meaning four things. ERRORED is now reachable rather than a dead badge; `A` and NEEDS YOU behave exactly as before.
- **The World summary separates errors from quota.** It previously merged them into one figure and reported only blocked input as needing a person.

**A truthful first ten seconds**
- **`LIVE` is no longer a hardcoded lie.** The shell shipped a connected-looking chip before any server result. A readiness reducer now drives the boot line through OPENING THE VILLAGE and LISTENING FOR LOCAL SESSIONS, and `LIVE` is unreachable until a snapshot is actually fulfilled — an opened socket is not evidence that data arrived.
- **Four different empty states.** "Still syncing", "no providers found", "providers found, nothing active" and "a watchtower is unreadable" were one ambiguous message. Silence and blindness are opposite operational facts and now read differently.
- **Provider health is visible.** The registry silently skipped unavailable adapters and swallowed watch failures. Providers now report unavailable, empty, healthy or degraded, with degraded reserved for a real read or watch failure — an idle provider is calm, not an alarm.
- **A boot failure keeps the village.** It used to replace the whole document with a `BOOT FAILED` tombstone. The branded shell now survives, with short English copy and a working TRY AGAIN. No filesystem path or stack text reaches the DOM.
- **The connection chip became an instrument.** SYNCING, LIVE, POLLING, RECONNECTING with a count, and STALE with the age of the last good snapshot, plus a lazy details popover. The stale clock ticks at most once a second and only while stale.

**One clock for the whole village**
- **Motion no longer depends on your refresh rate.** Camera follow used a fixed per-frame coefficient, the water clock advanced by a constant per update despite a computed delta, and idle stride pauses were counted in update calls — so the village literally ran faster on a 120 Hz display. All three now derive from elapsed milliseconds through a shared `MotionClock`, with 60 Hz output unchanged and reduced motion freezing the clock rather than slowing it.

**Beauty that yields in the right order**
- **Pressure with a moral compass.** One attributed input governs marks, weather, particles and sky. Cost is app-owned; host gap is recorded as evidence and never as a trigger, so another process saturating your machine can no longer make the village throw away detail. The shed order is fixed and tested — ambient weather and fauna, then ambient particles, then secondary glyphs, with the post-effect ladder last. Primary marks keep unbounded limits at every rung.
- **Calm nights are actually calm.** On clear weather with nothing waiting and nothing recent, ambient meteors stop, twinkle goes sparse and ambient sparkle stops, so the next real event is perceptible. Static stars, lanterns, real weather and every attention or event cue always survive.

**Light, ground and material**
- **The sun casts a moving shadow.** A continuous sun position was already computed and then discarded for three constants, so the key light jumped at phase boundaries and contact shadows, roof glints and highlights could disagree. One continuous solar vector now feeds structural and tower shadows, roof glints, agent grounding, the GPU key-facing term and god-ray direction, preserving the authored dawn/noon/dusk calibration and the stepped palette.
- **Mist sits on the ground.** Fog was a canvas-wide gradient plus screen-space bands. A quarter-resolution haze field derived from real water, lowland and road geometry now draws in the ground stage, so mist follows the river when you pan. Alpha is hard-capped and roads and the focused subject are carved open, so silhouettes and incident marks stay legible. No blur kernel; the authored pixel edges are intact.
- **Rain leaves a material memory.** Timber and earth had authored wetness coefficients that nothing consumed. Every non-fire class now responds within bounded, stepped highlights, and a deterministic drying transition reads as weather passing. Fire and emissive runes stay warm.
- **The mine and the portal get their own windows.** Seven landmarks had calibrated window rects; these two fell back to a generic radial blob. Both now have authored sprite-local rects and an occupancy-scaled doorstep spill — no roof cutaway, no interior reveal.
- **Authored channels finally reach the GPU.** Two atlas-only agents were shaded flat because the overlay looked only for individual sidecars, terrain used a procedural class map instead of its authored semantic classes, and props got heuristics. One resolver now serves all of them, sidecar first and atlas second, and derived art is idle-scheduled so a new villager appears immediately while its channels settle in behind it.
- **Sidecar-first resolution stopped being a per-frame texture flood.** That one resolver prefers a per-landmark sidecar over the atlas, but the GPU cache key for material and emissive is scoped to the *atlas page* — so an atlas-sourced landmark bound the shared `world-pilot:channels` key with its own 256×232 companion, and the next batch rebound the same key with the 2048×2048 page. Measured in the browser: 6 full-page re-uploads per frame, 103 MB/frame, `uploadMs` 50.3 against `gpuMs` 5.4, a 53 ms frame gap, and the GPU quality ladder pinned at `disabled:uploadMs` — which shut the direct GPU world off entirely, black canvas included. The fragment shaders also sample both channels with the albedo's `v_uv`, so those companions were being read at atlas sub-rect coordinates: wrong pixels as well as ruinous bandwidth. An atlas albedo now takes that atlas's channel pages with a page-scoped revision, and the per-landmark sidecar path is untouched for individually-sourced art. After: 0 uploads/frame, `uploadMs` 0, `cpuMs` 50.7 → 0.21, `within-budget`, back to the vsync ceiling.

**Memory and honesty**
- **Incidents are findable at a glance.** Zoomed out, the Canvas path drew only the waiting beacon and returned, so a crashed agent looked identical to a busy one. Errors, quota stops and blocked prompts now carry distinct static shapes at overview zoom in both render paths, shape-primary so the encoding is not colour-only.
- **The village no longer celebrates disappearances.** Every `COMPLETED` agent raised its arms, including the ten-minute departed projection that is documented as a *presence* marker rather than a result. Only a verified commit, push, release or milestone can now produce a celebration; a vanished session settles quietly.
- **Idle proximity is no longer rendered as conversation.** Two villagers resting near the same scenic point grew a chat bubble based on nothing but status and a 30-pixel radius — no message, no affinity, no event. That machinery is deleted. Real pairwise chat is untouched, and no canned lines replace the silence.
- **The Chronicler has a reason to walk.** It traced four fixed waypoints on a timer. It now waits at the Archive and makes a bounded errand only when something real was recorded.
- **The Book of Lives is visible.** Ten biography fields persisted while the dossier showed four counters and one milestone. Bounded chronological chapters now show first and last sighting and real history, honest about what was summarised, and scoped to the session when an identity cannot be trusted to be the same person.

**Sound that ranks what it hears**
- **One priority arbiter.** Six arrivals in a moment become one intelligible answer; a summons is never queued behind thunder. Urgent cues get their space by ducking ambience rather than by getting louder, with reserved master headroom.
- **Silence has state.** After a genuinely calm interval the bed settles into perceptible rest, with hysteresis both ways, so the next summons is heard rather than habituated away. Resting is distinguishable from a stalled engine. The generative music system is deliberately untouched.

**Kept honest**
- **A local pre-push gate.** `npm run gate:release` chains the quick validation, the replay smoke, the server security and fatal smokes, and a new boot-contract smoke that starts an isolated child server on an ephemeral port with a temporary HOME and proves the HTTP routes, a WebSocket handshake and initial snapshot, a delta and a resync. Browser and visual verification remain manual; nothing under `.github/` was touched.
- **The pre-push soak gate is now meaningful.** Its WebSocket reconnect probe used a hard 5-second deadline with no retry, but a cold provider scan on a populated HOME legitimately takes longer — an A/B against v0.35.0.1 measured cold `init` at 14.5 s and 8.4 s where the warm path returns in about 100 ms. The gate therefore failed for a pre-existing reason rather than for a regression. The probe now takes a configurable per-attempt deadline with bounded retries, reports init latency and retry counts per checkpoint, and applies its real ceiling to post-warmup steady state, so one cold scan is absorbed while a server that has degraded into multi-second snapshots still fails.
- **Real defects caught by the new tests, not asserted around.** A `Number(null)` coercion let pressure recovery begin before its probe window elapsed; audio aggregation had deferred cue construction so spatial panners and per-provider council bells were momentarily absent; and a `cacheStats()` shape change broke the World-to-Dashboard release contract. All three were fixed at the source rather than worked around in a test.
- **Two defects caught only by driving the real app.** With the whole unit suite green, a populated village still announced NO PROVIDERS FOUND: the provider route gained a health summary but the browser kept reading the legacy list, so every provider normalised to unavailable. And clicking empty ground left a stale Activity Panel open, because the deselection event was published and nothing ever subscribed to it. Both are fixed, and seven cross-surface invariants now make that class of contradiction fail a test instead of reaching an operator.
- **540 unit tests pass, up from 345.** `gate:release` is green end to end.

---

## v0.35.0.1 · Aug 30, 2026 — Hotfix

- **js-yaml 4.3.0 → 4.3.1** (CVE-2026-59870, quadratic CPU in `!!omap` resolution): merged the dependabot bump and refreshed the vendored browser copy at `claudeville/vendor/js-yaml.min.js`, which the dependency bump alone does not touch. Verified in-app YAML parsing against the refreshed vendor build.

---

## v0.35.0 — *The Whetstone* · Aug 30, 2026

Codex villagers get their weapons back under the WebGL world renderer, and every blade is held the way a blade should be.

**Weapons return to the GPU world**
- **Runtime equipment is baked into the GPU sprite sheet.** The WebGL renderer samples villager bodies from a packed sheet texture, so the codex weapons composited per-frame by the Canvas path (wrench, runeblade, dawnblade, crescent saber, earthbreaker, greatswords, heavy armor) never reached the screen. Each sheet cell now bakes back-layer equipment, body, and front-layer equipment with the exact Canvas geometry, preserving behind-the-body carry on away-facing directions and full lighting/grade on the weapon.
- **Blade tips are never truncated.** Cells in the equipped sheet carry 24px of padding per side — an upright dawnblade or polearm tip reaches well past the 92px body cell — and the GPU record's UVs and on-screen quad grow to match. Material/emissive sidecars are re-laid onto the same padded grid so their channels stay aligned.
- **Late-loading weapon art swaps in.** The composed sheet keys on the asset version, so a weapon sprite arriving after a fallback-vector bake rebuilds the sheet and re-uploads the texture.

**Weapons sit right in the hand**
- **Held blades stand near-upright.** Hand-held weapon lean is softened (up to −0.38 rad down to −0.20) so long sabers read as gripped swords instead of shafts tilted across the villager's head. Applies identically to the Canvas and WebGL paths.

**Kept lean under a swarm**
- **Same-profile villagers share one equipped sheet.** Composed sheets (albedo plus padded sidecars) live in a bounded shared cache — a 20-agent audit swarm of one model costs a single ~6 MB sheet, not one per villager — and the cache empties with the other shared sprite caches on renderer release.

---

## v0.34.2 — *The Golden Cord* · Aug 26, 2026

Advisors stop wandering the village as anonymous strangers: the counsel bond between an agent and its advisor is now a visible, living relationship.

**The advisor bond is explicit**
- **Advisors are recognized as such.** An omp advisor thread (a subagent session named `__advisor`) is detected once at the domain layer and carries the pairing with the session it counsels everywhere — world tags, sidebar, inspector, and toasts all read "Advisor" instead of the raw slug.
- **A golden cord links the pair.** A solid tether in the advisor's trim colour joins advisor and advisee, with a counsel mote travelling along the curve toward the advisee. Under reduced motion the cord keeps a static midpoint bead. Advisor pairs are excluded from the faint dashed family-tether pass, so the bond never double-draws.

**Advisors keep counsel at their advisee's side**
- **Shadowed movement.** The advisor's routing intent now pins it to whatever building its advisee works at, outranking the advisor's own tool, git, alert, and token cash-out pulls; only a live conversation may briefly draw it aside. The existing related-agent slot bonus then seats the pair on adjacent tiles.
- **Ordinary subagents are untouched.** Task children keep their previous gentle join/follow behaviour and dashed family tethers; the stronger choreography is gated on the exact advisor identity.

---

## v0.34.1 — *The Namekeepers* · Aug 26, 2026

Villagers reclaim their stature and keep their names in view, from a quiet path to the busiest gathering in town.

**Villagers stand at village scale**
- **Agent sprites are 32% larger.** The authored characters, equipment, silhouettes, and interaction bounds now hold their own beside the village's newer hero-scale landmarks without changing movement or world geometry.
- **Selection stays true to the visible body.** Hit targets grow with the character art, so the larger villagers remain natural to hover and select.

**Every villager keeps their name**
- **Names remain visible at every zoom and crowd density.** Overview and compact render modes use readable compact nameplates instead of status-only glyphs, and dense clusters no longer fade routine labels toward invisibility.
- **Buildings no longer absorb identity.** Agents working at a landmark keep their own nameplate rather than disappearing into a building tally at low zoom.
- **Crowds degrade by overlap, never anonymity.** Label placement still searches for a clear slot; when a cluster exhausts every clean position, the least-overlapped slot is used instead of suppressing the name.

**Checked in the crowded square**
- **Both render paths retain identity.** Canvas fallback and the default GPU overlay share the persistent-name behavior, including compact and minimal annotation modes.
- **Dense-scene verification stays clean.** The deterministic 24-agent label-density scene keeps every name present with no browser warnings or frame errors, and focused salience, sprite-overlay, and dialogue-layout checks pass.
- **The release gate survives a new day.** Chronicle export fixtures now derive today and yesterday from the local calendar instead of expiring after their authored date.

---

## v0.34.0.1 · Aug 25, 2026 — Hotfix

- **Only a real question is held open.** The speech hold introduced in v0.34.0 also matched the plain `waiting` status, which is assigned to any session whose file has merely been quiet for 30 seconds to two minutes. An agent that simply paused could therefore re-surface arbitrarily old prose. The hold is now limited to `waiting_on_user`, the status reserved for an actual question or blocked input; every other state keeps the normal 90-second ceiling.

---

## v0.34.0 — *True Voices* · Aug 25, 2026

Villagers stop reciting written-for-them lines and start saying what the models actually wrote. Around that, the world gains authored lighting that survives the GPU path, native art for every landmark, villagers who keep their faces between restarts, and a backend that stays bounded under load.

**Villagers speak for themselves**
- **Every bubble is the model's own text.** Speech is extracted from Claude, Codex, OMP, Grok, OpenCode, Gemini, and Kimi sessions and carries its origin, authorship, and fidelity. The handwritten intent and lore phrase pools are gone, along with the 24-character cap that reduced real sentences to fragments.
- **Nothing is invented to fill a silence.** With no attributable line, the villager says nothing and status stays legible through glyphs, rings, and the long-wait clock. Reasoning renders as a tailless chip rather than a quote, because an excerpt of a long thought is not something the model said.
- **Speech expires the way the work does.** A working villager's line fades on the normal window, a finished agent's parting summary fades sooner, and an agent blocked on you keeps its question until you answer it — flagged as awaiting a reply so an old question is never passed off as something just said.
- **Extraction is sanitized and gateable.** Secrets, keys, emails, and bidi controls are stripped and home paths rewritten before text ever reaches the browser. `CLAUDEVILLE_DIALOGUE_SOURCES` limits which kinds are read at all, and withheld sources are never serialized.
- **The selected villager keeps a narration log.** Twenty entries over five minutes, each with its untrimmed text and exact source, so a bubble that scrolled past is still readable.

**Light behaves the way it was authored**
- **Authored light colour survives the GPU path.** Forge, lighthouse, portal-rune, and lantern lights keep their RGB instead of collapsing to one warm default, and light identity and priority are retained for culling.
- **Emissive and occluder channels are no longer guessed.** Authored emissive RGBA reaches the GPU texture directly rather than being reconstructed from albedo, and occluder height and strength stay distinct through the shadow trace.
- **Every provider gets its real material.** GPU agent overlays read the shared provider material table and packed companion channels, so Gemini, DeepSeek, and unknown providers no longer inherit a metal-or-fabric guess. District light steps through defined bands instead of sliding.
- **Local weather stays local.** District trouble below a fifth of the scale no longer fogs the whole village; ground haze and lighting bias composite per district over either renderer.

**A village built from native art**
- **All nine landmarks are native sprites.** Archive, Task Board, Forge, Mine, and Observatory are regenerated as structure-only art, retiring the last five hand-drawn mask cutouts. The Observatory becomes grey stone under a blue-slate dome with a brass telescope; the Harbor becomes a steampunk Harbor Masters Guild of stacked timber and stone, copper machinery, catwalks, and a clockwork loading crane.
- **Material coverage reaches the whole roster.** Companion material, emissive, and occluder channels cover the remaining provider and terrain identities, and landmark glow stays restrained enough that daylight never turns a window into a disc.
- **Atlas baking fails before the runtime can.** An oversized page is rejected up front with its required size, limit, overage, and offending frame, and channel tooling reads one registry so adding a channel is a contract edit.

**Villagers you recognise**
- **Faces and names persist.** Appearance and generated names derive from a stable biography identity rather than a session id, so a returning villager looks like itself.
- **Departures linger honestly.** A vanished session stays ten minutes as an explicitly departed villager — static, dimmed, non-emissive, with a `DEPARTED` plaque — then evicts oldest-first, reclaiming its identity if it comes back.
- **Sol paladins carry their blades again.** The Codex dawnblade was drawn behind its own body in every direction, hiding roughly two thirds of the weapon and leaving authored empty hands gripping air. It is now held in view, and tucks behind the body only when the villager faces away.
- **Mood reflects pressure.** Context pressure and long waits feed anxiety, and model-tier pacing varies only slightly so urgency stays the louder signal.

**An operator surface that answers**
- **Sound locates itself.** Cues pan to the agent's real screen position, eight providers get distinct voicings, council bells scale with team size, and captions carry cue identity even with audio off. A hidden-tab summons briefly resumes the audio context and re-suspends.
- **Search, spend, and export do their jobs.** Search indexes tool names, touched paths, and commit messages without detail-fetch storms; the Spend Map rolls costs up by project and provider; Chronicle exports injection-safe Markdown and CSV.
- **Keyboard parity across both modes.** Dashboard gains roving card traversal, Enter/Space activation, Escape deselection, and a jump to the longest-waiting agent, with focus preserved through live reordering.
- **One place for settings.** A SET chip centralizes sound, volume, audio mode, the five-channel mix, auto-camera, desktop alerts, and sidebar state, with reset to defaults and no change to stored formats.
- **Fixes to shipped behaviour.** CSV neutralization catches dangerous prefixes after whitespace and quotes tabs; Markdown export neutralizes links, images, and raw HTML; BGM mode forwards its full payload again; attention and caption announcements collapse into one; date selection commits only after a successful read; popovers scope focus and Escape correctly.

**Bounded backend, continuous checks**
- **Git enrichment can no longer stall a poll.** Enrichment runs as a stale-while-revalidate worker with two concurrent jobs, a shedding queue, request coalescing, a command timeout, an output cap, and retry backoff. Cached state serves immediately and failures keep last-good data.
- **Cache-token accounting is shared.** One normalization path covers all seven providers while preserving each one's quirks, and `/api/perf` now reports process errors and Git-worker telemetry.
- **The pipeline is exercised, not assumed.** CI runs `validate:quick` on push and pull request, and an end-to-end replay drives real adapters through a real server and a raw WebSocket client, reconstructing JSON-Patch deltas and checking the full-snapshot floor.
- **Lifecycle records stop inventing history.** The Chronicle upgrade handles blocked connections with a visible degraded state, departures log as departures instead of false completions, departed agents stop accruing affinity, and the unattended digest reports only still-unresolved state.
- **A crash that only a browser could catch.** A missing bubble-height constant made the world renderer throw every frame and pause itself to a black canvas; the constant is restored and geometry tests now execute the draw path. The release closes with 345 passing checks, 0 frame failures, and 120 fps in both World and Dashboard.

---

## v0.33.3 — *The Returning Tide* · Aug 23, 2026

Commit fleets are visible in World mode again. The default WebGL renderer now carries Canvas-only harbor traffic onto the transparent world overlay instead of covering it with the opaque GPU scene.

**The fleet returns**
- **Unpushed commits are ships again.** Commit boats, packed fleets, repository flags, mooring marks, and harbor cargo labels render above the GPU-resident village while keeping their existing world positions and motion.
- **Push celebrations survive the compositor.** Harbor finale effects now use the same visible overlay whenever a GPU frame succeeds, so the journey from waiting commits to a shipped convoy remains complete.

**The renderer keeps its fast path**
- **Only the missing Canvas category is replayed.** Buildings, props, and agents stay on the GPU path; the overlay selectively draws harbor traffic without duplicating the rest of the village.
- **The fallback remains unchanged.** Canvas mode still uses its original depth-sorted pass, while focused tests cover selective GPU-overlay replay and the full 151-test quick validation remains green.

---

## v0.33.2 — *The Lettercarvers* · Aug 23, 2026

In-world text stays sharp on every display. The world canvas now picks its resolution from the physical pixel grid instead of a flat cap, so the browser can only ever scale the village by a whole number.

**Readable at any display scale**
- **The world renders at native device resolution.** The backing store was previously capped at CSS resolution, so on a Retina display every name plate, building plaque, and speech bubble was drawn at half resolution and stretched back up. Retina desktops now draw the village at full device resolution.
- **The canvas never lands between pixels again.** Large viewports used to fall to a fractional resolution and were then rescaled by a non-integer factor with nearest-neighbour filtering, which shredded the 1px strokes of the pixel fonts. Resolution is now always the device ratio divided by a whole number, so one canvas pixel covers an exact block of screen pixels; oversized viewports get chunkier, never smeared.
- **Browser zoom and mixed-DPI displays are handled.** Zoom tiers snap to whole backing pixels at fractional device ratios, and moving the window between a laptop panel and an external monitor now rebinds the canvas instead of leaving it scaled by the old ratio.

**Sharpness where it counts**
- **Annotations no longer thin out just because the display is sharp.** Agent render tiers and the fast sky, atmosphere, and prop paths measure the scene in layout pixels; a Retina canvas is no longer mistaken for a four-times-busier village.
- **Pixel budgets are spent deliberately.** One per-surface ceiling drives the whole ladder: laptop and 1440p-class viewports run native, 5K/6K viewports step down one whole rung, and the smooth sky caches stay at layout resolution because gradients gain nothing from four times the pixels.
- **Context loss no longer strands the water mask.** The PostFX mask is released with the other volatile surfaces and rebuilt on the next frame.

---

## v0.33.1 — *Quickened Glass* · Aug 21, 2026

World mode now reaches its fast steady state without trading away the Glasswrights renderer, while daylight lighting and animated water remain visually stable throughout GPU warm-up.

**A faster first watch**
- **GPU warm-up starts lean and restores the full scene quickly.** New contexts begin on the minimal effects rung, skip clear-weather work that cannot affect the frame, avoid unused daylight emission/bloom targets, and recover through the quality ladder once shader and texture uploads settle.
- **Local-light shading costs less after dusk.** The occlusion trace keeps its stepped pixel-shadow character with three samples instead of five, reducing the most expensive repeated texture work without flattening night lighting.

**Sunlight behaves like sunlight**
- **Point-light halos now answer to ambient darkness.** Broad daylight suppresses lighthouse, harbor, building, and lantern floodlight halos across direct GPU, flattened PostFX, and Canvas paths while authored glowing windows, runes, and fire pixels remain identifiable.

**One village, one composition path**
- **Adaptive recovery no longer flickers boats or water features.** Even at the lowest quality rung, the direct GPU scene remains resident while optional effects recover in place, so Canvas-only fauna and water layers cannot blink through between frames.
- **Release checks cover the regression.** Day/night browser captures, forced quality recovery, World/Dashboard switching, agent selection, 142 unit tests, sprite audits, and building/terrain validators all pass without console or frame errors.

---

## v0.33.0 — *The Glasswrights* · Aug 21, 2026

World mode becomes a semantic, GPU-resident pixel diorama: the village now knows which agents matter, which surfaces receive weather and light, and when visual detail should yield to operator clarity.

**A world with material memory**
- **WebGL2 now renders the village directly.** Terrain, landmarks, props, and animated agent frames stay in GPU-managed textures instead of uploading one flattened Canvas frame every render. The complete Canvas path remains available with `?renderer=canvas`, and `?postfx=0` still provides the allocation-free escape hatch.
- **Nine landmarks gained authored material contracts.** Stone, timber, metal, water, foliage, fabric, cobble, glass/runes, and fire respond differently to phase light, rain, fog, reflections, local occlusion, and quantized sun bands. Emissive windows, runes, forge fire, lanterns, and the lighthouse now bloom from named masks—and stay restrained in broad daylight.
- **Deterministic atlas tooling ships with the renderer.** A reviewed 18-asset, 209-frame pilot includes byte-stable albedo/material/emissive/occluder atlases, manifest validation, channel contact sheets, mask-fix tooling, and safe defaults for assets without companions.

**The crowd speaks more clearly**
- **One salience governor now owns the scene.** Needs-you, error, selection, recent events, working detail, and ambience share collision and occupancy budgets. Primary cues never disappear; routine particles, plaques, labels, and tool text quiet down before the village art does.
- **Names and thoughts have a stable grammar.** Agent identity stays below the feet, thoughts and current actions stay above the head, and both participate in one collision plane. GPU animation uses complete source silhouettes so movement no longer drops body or equipment pixels.
- **Claude and Codex share five readable action poses.** Read, work, think, talk, and celebrate add small modular pixel gestures without changing simulation cadence, and reduced motion keeps a complete static version of every cue.

**Triage before transcript**
- **Dashboard cards default to compact dossiers.** A cross-project queue orders Needs You, errors/rate limits, high burn, working sessions, and quiet agents; full tool/message history expands only for the selected card.
- **Inspection preserves orientation.** World selection saves the overview pose, composes against the detail panel, and restores the camera unless the operator moved it manually. A compact controls popover documents navigation and replay commands.

**Built to degrade cleanly**
- **Historical routes no longer web over the village.** Hour-long movement history stays recorded for diagnostics but is not painted across the overview; only a short, restrained recent route survives for the selected or action-needed agent.
- **Renderer budgets now name every owner.** Upload, shader, frame-gap, texture, attachment, buffer, Canvas, atlas, and trail diagnostics feed a hysteretic quality ladder. Context loss, Dashboard suspension, visibility changes, and resume release and rebuild resources without stale-context warnings.
- **Release evidence is reproducible.** Deterministic World scenarios, hardware metadata, overlay censuses, performance scripts, and 20 approved day/night visual baselines cover the new pipeline. The final suite passes 141 unit tests plus building, terrain, sprite, material-channel, and visual-diff gates.

---

## v0.32.0.1 · Aug 21, 2026 — Hotfix

GPU light glows no longer render as bright daylight discs (seen over the market stall and torches around Command), and the baked lantern posts got their night halos back.

- **The disc was a falloff bug, not a gating one.** The glow shader's hard 0.35-radius core drew a solid ball where the Canvas-2D pass draws a cached radial gradient (0.5 alpha core mixed toward white, 0.25 at a third of the radius, fading to the rim). The shader now reproduces that exact gradient, at the 2D pass's `0.14 × lightBoost²` strength envelope.
- **Day visibility preserved where the 2D path has it.** The ambient stamp pass is *not* night-gated in 2D — transient semantic lights (arrivals, rituals, relationship cues) and faint building glows keep their daylight presence instead of being suppressed wholesale.
- **Lantern posts glow at night again.** The baked lantern/brazier prop halos come from a separate, night-gated 2D pass (`_drawLanternGlows`) whose sources were never in the light feed — the GPU path had dropped them. They are now fed as flagged lights carrying the lantern night factor (`0.42 × nightFactor`, dusk-onward only).

---

## v0.32.0 — *Lanternfire* · Aug 21, 2026

World mode gains a hybrid GPU pipeline: the Canvas-2D village stays the source of truth while a new WebGL2 post-processing stage grades, glows, and blooms the finished frame — and steps aside automatically the moment it cannot earn its keep.

**The village learns to glow**
- **Night belongs to the lanterns.** Building windows, watchfires, braziers, the forge, and the lighthouse beacon now bloom into nearby roads and harbor water through a GPU bright-pass and Kawase blur, driven by the same light registry the 2D renderer already keeps.
- **The atmosphere grade moved to the GPU.** When the post stage is active it owns the day/night grade and edge vignette from the same atmosphere inputs; the classic 2D multiply grade remains byte-for-byte intact as the fallback path.
- **Water bends the light.** Harbor and shoreline tiles get flow-aware displacement and a faint reflection hint, masked by a quarter-resolution water mask that rebuilds only when the camera moves.
- **Weather, rays, and pulses.** Dawn/dusk god rays, forge heat haze, incident chromatic pulses, and a low-amplitude film grain round out the pass — every animated term honors the motion budget and freezes under reduced motion.

**Text never gets graded**
- **A third canvas carries the UI.** Labels, bubbles, primary marks, weather foreground, screen particles, cinematic letterbox, and the debug overlay now draw on a dedicated overlay canvas above the GL output, so post-processing can never distort a letter.

**It degrades before it drops frames**
- **A hysteretic effects ladder.** Sustained over-budget frames shed god rays and reflections first, then collapse to grade-plus-glows, then hand the whole frame back to Canvas-2D — the scene itself is never half-rated or half-resolved. Healthy frames probe back up slowly.
- **Stalls cannot hide.** The ladder watches instrumented upload/CPU/GPU timings *and* the raw gap between frames, so driver-side stalls that dodge the timers still trigger fallback.
- **Escape hatches.** `?postfx=0` skips the GPU path (and its allocations) entirely; Shift-D shows live post-FX level, timings, and texture bytes; WebGL2 absence or context loss falls back instantly with no visual regression from v0.31.

---

## v0.31.0.1 · Aug 20, 2026 — Hotfix

World mode now renders through an opaque canvas, sparing the desktop compositor per-frame alpha blending of the whole village layer.

- **The canvas declares itself opaque.** The sky pass already repaints the full viewport every frame, so the World canvas backing store is created with `alpha: false`; the browser compositor can skip blending the layer against the page. Measured on a busy 240 Hz desktop, worst-case frame pacing tightened from 21 ms to 16.8 ms with no visual change.

---

## v0.31.0 — *The Taskboard* · Aug 12, 2026

ClaudeVille now follows Oh My Pi orchestration as a first-class provider, keeping the parent session, nested agents, lineage, conversation, tool activity, and usage visible in the same village watch.

**The whole party stays in view**
- **OMP has a proper adapter.** ClaudeVille reads OMP's local session transcripts without modifying them and discovers both orchestration parents and nested agent runs.
- **Lineage survives the handoff.** Parent-child links, agent names, model identities, and underlying providers remain attached as nested work moves through the village.
- **Details carry the work.** Session detail views now include OMP messages, tool history, response usage, and token totals instead of reducing an orchestrated run to a single process row.

**A new house on the map**
- **The taskboard welcomes OMP.** Provider labels, badges, hues, arrival cues, agent prefixes, and home-building placement all recognize OMP sessions consistently.
- **The watch stays local and read-only.** OMP data comes from `~/.omp/agent/sessions/`; the server watches transcript changes and never writes to provider state.

**Pressure you can verify**
- **The release gate is green.** Dedicated OMP adapter coverage passes alongside the full 101-test dependency-free unit suite, syntax checks, live API detail checks, and a browser dashboard smoke test.

---

## v0.30.0 — *The Quartermaster* · Jul 28, 2026

ClaudeVille now keeps substantially more headroom during long watches. Session readers reuse bounded work, World releases its heavyweight resources while Dashboard is active, and the keep's controls communicate their state in one compact glance.

**The village carries less**
- **Dashboard truly puts World to sleep.** Switching modes releases the World canvas, decoded sprites, hit masks, outlines, composited agent sheets, and volatile caches, then restores them before animation resumes.
- **Trails remember the journey, not every footfall.** Paths now follow visible sprite movement, suppress stationary duplicates, compact older samples, and enforce bounded hydration and rendering.

**Session watching stays warm**
- **Provider readers reuse bounded work.** Claude transcript tails are projected once, while Gemini, Grok, Kimi, and OpenCode use capped caches and active-first or resumable discovery paths instead of repeatedly sweeping full histories.
- **Git stays quiet until something changes.** Ref-aware signatures, longer-lived caches, scoped invalidation, and coalesced watcher events make unchanged warm refreshes zero-command while retaining nested-ref detection.

**Long-running state has firm edges**
- **History cannot grow without limit.** Chronicle reads are paginated, agent signatures stay compact, biography and affinity memories are capped, and superseded WebSocket snapshots are released promptly.
- **Background work respects ownership.** Desktop notifications close cleanly, delayed modal reads cannot replace newer content, and hidden activity panels stop unnecessary timer work.

**Four controls, one glance**
- **Log → Alerts → Sound → Cinema.** The topbar's text controls are now a scroll, town bell, minstrel notes, and scrying eye. Inactive toggles recede into warm gray; active controls catch the keep's torchlight.

**Pressure you can verify**
- **Runtime health is measurable.** Diagnostics now report watcher, parsing, Git, trail, canvas, and asset pressure, backed by stricter watcher checks and warm-up-aware soak gates.
- **The regression floor is broader.** Oversized transcripts, deep provider indexes, nested Git refs, bounded trails, mode suspension, lifecycle ownership, and quota body limits all have focused coverage.

The release gate covers 100 dependency-free unit tests, 250 World–Dashboard transitions, bounded oversized-transcript and trail fixtures, zero-command unchanged Git refreshes, and a fresh-code 10-minute browser/30-minute server soak with no frame failures, no retained Dashboard World surfaces, browser heap inside its growth gate, and negative server-RSS slopes.

---

## v0.29.0.2 · Jul 27, 2026 — Hotfix

Agents now stay on the landmark bridge's center deck and complete crowded crossings without being redirected or pushed backward.

- **The crossing matches the art.** Only the authored center deck is walkable; decorative side spans, rails, lanterns, and water remain outside the traversal grid.
- **Completed agents keep their destination.** Ambient routes are no longer discarded and rebuilt every frame when a completed or idle status has no new destination.
- **Opposing traffic keeps moving.** Bridge lanes follow the crossing's authored direction, ignore non-walkable spans, and preserve forward progress while agents separate.

---

## v0.29.0.1 · Jul 27, 2026 — Hotfix

Agents now keep making forward progress through crowded roads and building approaches instead of turning back and forth around the same few pixels.

- **Crowd steering cannot undo a step.** Lane discipline and collision separation retain their useful sideways motion, but corrections that would push an agent farther from its current waypoint are constrained so slowed or congested villagers cannot be held in place indefinitely.
- **The failure stays fixed.** Focused regression coverage reproduces a slow walker facing a stronger reverse correction and proves it still reaches the waypoint.

---

## v0.29.0 — *The Wardens* · Jul 26, 2026

ClaudeVille now guards its private local data, keeps session history truthful across failures and reloads, and stays bounded through long-running work and heavy weather.

**The gate is local again**
- **Private data stays on the machine.** The server now binds explicitly to IPv4 loopback, rejects non-local hosts and cross-origin browser requests, and exposes WebSockets only on the validated same-origin `/ws` path. Malformed, unmasked, fragmented, or oversized frames are closed cleanly instead of being accepted by the hand-written protocol layer.

**The village does not rewrite its own history**
- **Transient failures no longer empty the town.** A failed provider poll is distinct from a successful empty result, so brief read or network failures preserve the current village. Agent details, usage panels, and Dashboard footers clear at identity boundaries instead of showing another agent's stale data.
- **Reloads are idempotent.** Biography pushes, meetings, messages, shared Git events, moods, Chronicle entries, and spend totals now retain compact bounded identities or watermarks. Reloading the same evidence cannot inflate milestones, relationships, streaks, or the day book, and shutdown waits for pending Chronicle and spend writes before closing storage.

**Every authored route leads somewhere**
- **World visits use real capacity.** All 83 base and overflow visit slots are unique, walkable, and reachable from the gate. Blocked targets can fall back only to an adjacent tile, so agents no longer report success while stopping several tiles away.

**Less repeated work**
- **Live transcripts stay warm.** Claude and Codex reuse parsed JSONL tails and parse safe appends incrementally. Claude's historical subagent scan now rechecks active children without restatting thousands of cold transcripts every broadcast, cutting measured warm collection from roughly 95–154 ms to 25–38 ms on the release workstation.
- **Rain keeps its character without taking the frame.** Rain, water, fog, puddle, and reflection work is bounded and profiled only when requested. Paired release runs kept heavy rain within 28.6% of clear weather at 25 agents and 21.4% at 50, with zero frame failures.

**Controls that work the way they look**
- **Keyboard and screen-reader paths are complete.** Sidebar agents, parent links, Dashboard selection, modal focus, and toast announcements now use native non-nested controls and explicit state. Gemini and appearance/team changes also resolve to the same avatar identity in World and Dashboard.

The release gate passed 73 dependency-free unit tests, a 250-switch browser lifecycle run, security and API probes, all sprite and World validators, a zero-vulnerability dependency audit, and a 60-second live soak with stable listener, watcher, canvas, cache, heap, and RSS bounds.

---

## v0.28.1 — *Chisel & Grain* · Jul 25, 2026

A pass over the places where the pixel village was quietly drawing itself in vectors — smooth curves, resampled lettering, and authored art that never reached the screen.

**The gate says its own name again**
- **CLAUDEVILLE is legible.** The town's name was baked into the gate sprite at a five-pixel cap height and then sheared onto the isometric axis along with the masonry, which reduced it to "ELAUDEVIL.E". Stone survives being resampled; letterforms do not. The band is now empty in the art and the name is drawn live into it, sheared to sit in the band while every glyph stem stays on a whole pixel column. Sharp at every zoom, day and night.

**Water is one body again**
- **The checkerboard is actually gone.** Depth shading covered only the lower half of each tile with a hard seam across the middle, which tiles into precisely the light/dark checkerboard the last overhaul removed from the depth *classification*. Shading now covers the whole tile and follows the shore distance already computed for each body of water, so lagoon, river and sea grade from rim to centre as coherent masses.

**Art that was already made now shows up**
- **Monuments are the sprites they were drawn as.** Every one of the village's monuments was rendering as stacked antialiased ellipses — smooth grey discs in a world of hard pixel steps — because the asset manager was never handed to the monument layer. The four authored cairn, stele, obelisk and founding-stone sprites now draw, and major monuments get their quiet mote trickle.

**The wall stops looking sketched**
- **Ivy and shrubs are pixels, not strokes.** The trailing ivy was a soft two-pixel polyline and the shrubs were ellipses; both read as marker scribbles against hard-edged planks. They are now stepped forms with a direction of light.
- **Torches burn in steps.** Flames were two sharp vector triangles; they now taper in stacked rows around a lit core.
- **The footing meets the ground.** Where the stone footing tumbles out it drew four flat grey squares outlined on all four sides, with no shading and no contact — UI boxes sitting on the sand. They now carry the same lit-edge and shadow treatment as the course above, with contact shadows and a slight stagger.

**One hand drawing the whole village**
- **Shared pixel primitives.** Flames were implemented four separate times — gate brazier, wall torch, command watchfire, watchtower beacon — each as filled triangles or quadratic curves that read as paper cutouts. They now share one stepped-row flame with a lit core, and the beacon brazier is a pixel bowl rather than an outlined vector ellipse.
- **Water tiles meet exactly.** The depth tint is rasterised with the exactly-tiling isometric scanline decomposition instead of a path fill, so translucent per-tile shading leaves neither a hairline between tiles nor a doubled dark lattice where they overlap.

**Ground that does not repeat**
- **Interior terrain varies.** The tileset holds one source cell per edge pattern, so every fully-interior tile drew the identical image and a field of dirt or grass read as a stamped repeat at tile frequency. Interior tiles now mirror horizontally on a per-tile hash — free variety, no new art, and the light direction is preserved.

**A coastline with courses**
- **The island edge is layered.** The sand lip and the cliff face below it were smooth vertical gradients, the one thing a pixel coastline cannot be. Both are now quantised into discrete courses, same silhouette and colours, in the same idiom as the rock above them.
- **The reef falls away.** Where a basin drops from shallow to deep the base art changes at a tile boundary, so the edge read as a hard staircase however smoothly the depth graded over it. Deep water bordering shallows now carries an inset darker rim, so the step reads as a shelf.

**Two artefacts, found by bisecting the render passes**
- **No more ruled lines across open water.** Long, perfectly straight pale streaks crossed the open sea. The shoreline foam mask counted neighbours *outside* the map as land, so every water tile along the edge of the tile array grew a coastline — foam drawn along a boundary that is an artefact of the array, not a feature of the world. Twenty-nine percent of all foam was spurious; the genuine coastlines keep theirs.
- **The sun stays in the sky.** The sun is drawn twice: once into the backdrop behind the world, and again in the canopy pass that deliberately composites over the village so aurora and shooting stars are not hidden behind it. That is right for the sun's glow and rays, which are additive and read as glare — and wrong for its body, which is opaque and was being stamped onto whatever lay beneath it, most obviously as a disc sitting on the ocean at close zoom. The canopy now carries only the glare; the backdrop still draws the full stepped disc, so the sun is crisp wherever sky is actually visible.

All of the added detail bakes once into the existing prop and terrain caches rather than running per frame; monuments got cheaper, not dearer, by moving from vector paths to sprite blits. Measured on the deterministic world benchmark: 48 FPS median at 10 agents and 40 at 25, at or above the v0.27 reference of 46 and 40, with zero frame failures.

---

## v0.28.0 — *Bell & Ledger* · Jul 25, 2026

The village can finally tell the difference between an agent that is thinking, one that is blocked on you, and one that has finished. It stops evicting the agents that need you, rings a bell you can hear from another window, keeps a day book of everything that happened, and tells you the truth about what you are spending.

**The town knows what your agents are actually doing**
- **Turn state read from the transcript.** Status came from a stopwatch on file modification time plus two hard-coded tool names, so "thinking", "blocked on you", and "finished" all looked the same after thirty seconds of quiet. ClaudeVille now reads the real signal: a closed turn means the next move is yours, and an unanswered tool call means a tool is pending.
- **Permission prompts are recognised.** A pending tool is judged blocked or merely slow from the session's permission mode, the tool's class, and how long it has been sitting — fifteen seconds for tools that are normally instant, four minutes for Bash and friends, immediately for a direct question. A long build is no longer mistaken for something that needs you.
- **Completed is a real status.** The soft-gold "completed" state has existed everywhere since v0.26 and nothing had ever produced it. Finished turns now light it up, in the world and on the dashboard.
- **Blocked agents say what they are blocked on.** "Waiting for approval — Bash" instead of a generic "Waiting for you", in both the dashboard card and the activity panel.

**Nobody vanishes while you are away**
- **Sessions that stop to ask stay in the village.** A session used to leave two minutes after its file went quiet — which is exactly when it finished a turn or stopped on a permission prompt. Those two states now stay resident for up to 45 minutes, capped, and are re-judged as their wait lengthens. Sessions that vanish mid-work still leave, as before.
- **Watching costs no more than it did.** Discovery, project tracking, and the file watchers all still run on the original two-minute window; only what reaches the browser holds residents.

**A bell you can hear from another window**
- **The tab tells you.** A count in the title and a marked favicon, so the village can reach you from a background tab on the other monitor.
- **A summons cue.** Needing a person finally has its own sound — a rising two-note call, distinct from the storm and distress cues, rate-limited like every other cue.
- **Alerts that lead somewhere.** The ATTN chip is now a button and `A` cycles waiting agents; both select and follow, so noticing and looking are one step. An optional ALERTS toggle adds desktop notifications, asked for by you and only fired while the tab is hidden.

**The Village Chronicle**
- **A day book you can read.** Arrivals and departures, waits and how long they lasted, finished turns, errors, rate limits, commits and pushes, all recorded to a readable ledger and timeline. Look away for forty minutes and the town can now tell you what you missed.
- **Told in the town's voice.** Commit subjects are dug out of the shell text agents actually ran and capped to one readable line; the two records git enrichment produces for a single commit collapse into one; repository watchers no longer "arrive"; and reloading the tab no longer re-announces the whole town. The recap opens from the LOG button in the topbar.

**Numbers that mean something**
- **Today, not lifetime.** The topbar's biggest number was the summed lifetime cost of whatever sessions were on screen; it lurched whenever one appeared or aged out. It is now the tokens observed today, banked from real growth and persisted across reloads.
- **Cache reads counted separately.** They are the same prompt re-read every turn and they dominated the total — the first cut of the burn rate read 486M tokens per hour. New tokens carry the headline; cache reads are priced into the day's accounting where they belong.
- **Quota headroom at a glance.** Two small gauges on the brand line show the 5-hour and 7-day windows and turn red near the ceiling. On a subscription that is the resource that actually runs out, so the dollar figure moved into the Chronicle and is labelled for what it is.
- **Alerts can no longer be crowded out.** When the topbar runs short of room the spend ledger yields first; the errored and attention badges always survive.

**Under the hood**
- **A test floor for the signal layer.** 44 `node:test` cases now cover turn-state derivation, pending-tool classification, status priority, residency, the day book, and the spend ledger — no dependency, no build step, wired into `npm run validate:quick`. They caught two real bugs while being written.

---

## v0.27.0 — *Fleetfoot Keep* · Jul 23, 2026

ClaudeVille now stays markedly smoother through crowded workdays and heavy rain without thinning the village, disabling weather, or lowering sprite quality. Repeated canvas work is reused where its pixels are identical, semantic crowd updates move off the per-frame path, and a deterministic benchmark makes World performance reproducible instead of anecdotal.

**Storms spend less paint**
- **Weather washes are reused.** The vertically varying overcast and fog grades render once into a one-pixel strip and stretch across the viewport, while live rain streaks, splashes, ripples, lightning, and moving fog keep their full animation.
- **Trails fit their actual footprint.** Persisted paths cache only the cropped area containing visible trail points instead of allocating a full transparent viewport canvas, with pixel-identical output.
- **Static atmosphere work stays static.** Immutable atmosphere asset descriptors and quieter frame bookkeeping remove repeated allocations without changing draw order or scene composition.

**Crowds share the work**
- **Equipment is rasterized once.** A bounded, scale-aware cache reuses pixel-identical Codex equipment layers across crowded scenes while arrival, archive, hand, and procedural weapon animation remains live.
- **One crowd snapshot serves the frame.** Building occupancy, visit allocation, relationship reconciliation, and team plaza preferences reuse shared agent state on their existing semantic cadence instead of rebuilding it for every landmark or frame.
- **Unchanged rosters stay quiet.** Identical two-second session snapshots refresh in-memory activity age without broadcasting full agent updates; minute-level age changes still reach the Dashboard and sidebar.

**Performance you can reproduce**
- **Deterministic World scenarios.** New 1, 10, 25, and 50-agent fixtures pin the camera, date, weather, render mode, and device scale for comparable clear and heavy-rain runs.
- **FPS and frame costs are recorded together.** The benchmark reports app FPS, raw animation-frame percentiles, slow frames, frame failures, host load, and optional update/render segment profiles while counterbalancing run order.
- **Stable-load release reference.** On the release workstation at 1600×1000 and DPR 1, median clear-weather FPS measured 60, 46, 40, and 33 for 1, 10, 25, and 50 working agents; heavy rain measured 29, 27, 24, and 22, with zero frame failures across all 24 runs.

---

## v0.26.2 · Jul 22, 2026 — Hotfix

ClaudeVille's pixel art now stays clean at every resting World zoom, including when the browser is displayed below 100%. Common 1080p layouts also render at native canvas resolution instead of passing through avoidable fractional resampling.

**Crisp at every resting zoom**
- **Display-pixel-aligned camera tiers.** World zoom levels adapt to sub-100% browser scaling so each authored sprite pixel occupies exactly one, two, or three physical pixels after the camera settles.
- **Every camera path agrees.** Wheel and keyboard zoom, agent follow, cinematic framing, resize recovery, auto-framing, and scripted capture poses all resolve through the same aligned zoom tiers.
- **Live browser scaling stays stable.** Changing browser zoom remaps current and in-flight camera poses without losing the chosen tier or leaving the World at a fractional resting scale.

**More native-resolution coverage**
- **1080p stays native.** The visible-canvas budget rises from 1.5 to 2 million pixels, covering common full-HD World layouts without downsampling.
- **Large canvases remain guarded.** Higher resolutions still scale progressively within the aggregate renderer budget, preserving the existing memory and frame-rate protections.

---

## v0.26.1 — *Firm Foundations* · Jul 18, 2026

ClaudeVille's landmarks now belong to the terrain beneath them. Every World building has an explicit grounding contract, so foundations, thresholds, shadows, and waterfront supports follow the site instead of reading as raised sprite slabs.

**Every building meets the ground**
- **Nine authored grounding profiles.** The Command Center, Portal, Archive, Task Board, Forge, Mine, Observatory, Watchtower, and Harbor now declare their terrain relationship, contact span, shadow shape, and entrance threshold explicitly.
- **Foundations belong to the world.** Terrain aprons and threshold paths are baked into the terrain cache, while the Archive's dais, Harbor quay, and Watchtower pilings keep their intentional elevation without making the whole sprite float.
- **Raised lawns and false platforms removed.** Structure masks and targeted site-color cutouts strip baked-in grass, stone, and dirt slabs from the affected sprites while preserving their pixel architecture.

**Contact that holds up in motion**
- **Structure-aware shadows.** Deterministic stepped contact shadows follow each building's actual footprint instead of using a generic resting ellipse.
- **Diagnostics for every landmark.** Shift+D grounding overlays expose profile mode, footprint, contact line, shadow polygon, threshold path, and validation state directly in the World view.
- **Full visual coverage.** Day and night baselines now center every building type, with manifest and world validators enforcing explicit dimensions, anchors, grounding modes, contact spans, and migration masks.

---

## v0.26.0 — *Painter's Guild* · Jul 17, 2026

The guild has repainted the whole town. The sea reads as one deep body of water instead of a checkerboard, the ground is hand-textured painterly turf and cobble, sky rewards burst over the village instead of hiding behind it, and every villager, building, card, and panel now speaks one color language. This is the largest visual overhaul since the founding — and it costs the town nothing: the desktop widgets were retired and every effect ships within the v0.25 performance budget.

**Water & ground, remade**
- **The checkerboard is gone.** Water depth is classified by distance-to-land, so lagoon, river, and sea read as coherent shallow-rim-to-deep-center masses with lerped tones, wet-sand shorelines, a one-mass sea gradient, and baked iso wavelets.
- **Painterly terrain suite.** All six Wang tilesets were rebaked as textured art: wildflower meadow, earthen paths, grey-blue cobbles, golden shore sand, teal shallows over sandy beds, cobalt deep water, flagstone plaza — generated through a new manifest-driven REST tileset pipeline.
- **The land coheres.** A low-frequency noise field turns per-tile confetti into authored masses; roads grow worn verges; a plank bridge now crosses the river mid-map; props cast contact shadows; building bases no longer seam against the terrain.

**Sky & light**
- **Rewards you can actually see.** Aurora, shooting stars, and sky-flares moved to the canopy pass over the village, with a warm whole-village pulse on a successful push; nights gain viewport-scaled stars and ambient meteors; the sun is a crisp stepped pixel disc; day length follows the season; fleet-driven storms take a subtle violet cast so the weather honestly says when the fleet is struggling.
- **Night keeps its promises.** Waiting beacons, selection rings, and incident pills are re-stamped after the atmosphere multiply, so the marks that must never be lost stay readable in the dark; ground fog drifts over the water at dawn.

**A crowd of individuals**
- **No more clone armies.** Per-sheet palette sources make per-agent variants and team sashes actually render, and every agent's animation phase is seeded from its id, so a crowd no longer breathes as one organism.
- **Legible at a glance.** Stronger selection rings, hover rings with name pills, contrast-fixed name tags, identical cluster bubbles that merge into one with a ×N chip, and provider-colored zoom-out impostors.

**One town, two windows**
- **One status language.** A single canonical status ramp feeds both canvas and DOM through a boot-time token bridge — guarded by a new smoke check so it can never drift again — and `completed` is finally a first-class, softly golden status everywhere. Rate-limited moves to steel blue, and provider hues no longer collide with status hues.
- **The dashboard earns its keep.** Attention-state header washes, collapsed empty tool history, FLIP-animated reorders, relative timestamps, a calmer chip row, district-tinted portraits, ambience that follows the world clock, and a warm hearth glow under the grid. Modal and toasts join the parchment-and-bronze fold with proper dialog semantics.
- **Landmarks with presence.** Chronicle monuments are real sprites (cairn, stele, obelisk, founding stones) with a quiet mote over major ones; occupied buildings grow lit windows, occupancy pennants, and a dais ring; the observatory opens its dome aperture at night; an empty village gets a slow dusk tour.

**Craft under the hood**
- **44+ PixelLab asset bakes.** Broken cube layers rebaked as isolated objects, placeholder props and vegetation replaced, effort rings made distinguishable, and a validator upgrade (dimension + cube-fill heuristics) that would have caught every shipped defect.
- **Budget respected.** Rain-veil and gradient-allocation hot paths removed; every new motion ships its reduced-motion static fallback; camera event cues honor reduced motion.
- **Sharp at your size.** Canvas backing snaps to pixel-uniform ratios only when nearly free — 1080p and up keep full sharpness instead of a 2× nearest upscale.

**Farewell, widgets.** The macOS menu-bar app and KDE Plasma widget are retired, along with their build scripts, routes, and checks — one surface, done well.

---

## v0.25.2 — *Town Crier* · Jul 17, 2026

Kimi villagers now speak plainly about the tools they wield, and the town's records of where Kimi Code sessions live are hardened against the current session-store layout.

**Clearer Kimi captions**
- **Questions are heard.** AskUserQuestion turns now surface the actual question in villager captions and the Activity Panel instead of a blank tool input.
- **More tools named outright.** Task, skill, and cron-style calls now show their identifiers (`task_id`, `skill`, `id`) in captions and tool history rather than falling silent.

**Hardened Kimi Code session mapping**
- **The right home address.** When the session index lacks an entry, project resolution now prefers `state.json`'s top-level `workDir` over the agent `homedir`, which on current Kimi Code builds points inside the session store rather than at the project.
- **Fixtures stand watch.** Adapter fixtures now pin the `workDir`-over-`homedir` precedence, question captions, and the new tool-input fields, so future Kimi Code format drift fails loudly instead of emptying the village.

---

## v0.25.1 — *Open Waters* · Jul 14, 2026

Pushed commit ships now complete their voyage cleanly, fading into open water instead of turning back toward the island after reaching the sea.

**Clean departures**
- **No return leg after open water.** Successful push routes now end at the established sea-lane endpoint, removing the randomized final leg that could point ships back across the island.
- **Fade on arrival.** Each ship's opacity and mist timing follow its actual departure duration, reaching zero as the ship arrives at open water rather than several seconds afterward.
- **Regression coverage.** The deterministic Harbor scenario now verifies both the final route endpoint and zero opacity on arrival.

---

## v0.25.0 — *Steady Hearth* · Jul 14, 2026

ClaudeVille can now stay open through long coding sessions without its history, watchers, canvases, or village state growing without bound. The town keeps its existing look, motion, density, and two-second freshness contract while doing substantially less repeated work.

**A lighter, steadier runtime**
- **Watch only what is alive.** Historical provider trees no longer expand into tens of thousands of kernel watches; bounded discovery, active-file watches, stat probes, reconciliation, and deterministic shutdown keep the live footprint near 60 watches on the same corpus that previously required 44,669.
- **Session history stays bounded.** Claude transcript aggregation is incremental, byte-budgeted, cancellable, and cooperative for large first scans; shared tails, usage history, Codex discovery, and provider indexes now retain compact bounded state.
- **Refresh the part that changed.** Provider and Git invalidation is scoped to the affected session or project, with separate caches and immediate recovery after transient Git failures instead of repeated global rescans.

**A village built for long visits**
- **World state has firm horizons.** Fade colors, paths, cooldowns, tool events, Harbor replay state, visit intents, biographies, affinities, nicknames, landmarks, and chronicle work now expire or evict without changing what is visible on screen.
- **Clean starts and clean exits.** App boot, teardown, sockets, polling, details requests, audio visibility, renderer failures, WebGL context loss, canvases, listeners, and IndexedDB-backed work now have explicit ownership and bounded recovery paths.
- **The same town, less frame work.** Invariant water descriptors, unchanged-state Harbor and visit reconciliation, targeted building masks/outlines, finite sprite variants, and Dashboard geometry reuse reduce CPU and retained pixels without lowering scene quality or animation cadence.

**Desktop companions and diagnostics**
- **Stable widgets.** The macOS widget reuses its WebViews and single-flights refreshes; KDE guards superseded XHR batches. Both bundles use the self-hosted Press Start 2P font and its license.
- **Release gates for the long run.** Bounded `/api/perf` diagnostics and focused watcher, transcript, cache, lifecycle, World, widget, and soak smokes make memory and stability regressions reproducible.

---

## v0.24.2.1 · Jul 13, 2026 — Hotfix

Codex villagers spawned from large forked histories now retain their exact GPT-5.6 identity instead of falling back to the generic Codex model.

- **Correct model identity.** Delayed `turn_context` metadata is recovered with a bounded backward scan, restoring Sol, Terra, and Luna labels, reasoning effort, pricing, colors, and character sprites.
- **Regression coverage.** Adapter fixtures now cover both directly recorded GPT-5.6 variants and child variants inferred when Codex persists the parent's model.

---

## v0.24.2 — *Lamplighter's Watch* · Jul 12, 2026

Night stays dark enough for stars, fireflies, and torchlight to matter, but the village no longer disappears into the grade. Moonlight now preserves more terrain detail, while the lanterns already placed around the village cast broader pools of warm light across roads, bridges, work yards, and quiet research paths.

**Brighter nights, warmer roads**
- **A clearer moonlight floor.** The night grade lifts shadow detail and eases the darkest vignette edges without flattening the cool sky, deep water, or strong building silhouettes.
- **Lanterns light their surroundings.** Existing lantern and brazier props now act as true ambient point lights, spreading warm ground illumination around the bridge, gate approach, workshop, mine road, and village paths.
- **Focused flames, restrained glow.** Compact flickering halos remain at each flame while the wider light pools stay soft, keeping agents, labels, and status effects at the top of the visual hierarchy.

---

## v0.24.1 — *Stoneward* · Jul 12, 2026

ClaudeVille's waterfront boundary has grown into a proper fortified entrance. The old flat palisade and loosely assembled gate are replaced by darker timberwork, continuous masonry, asset-backed watchtowers, and a civic arch that carries the village name as part of the structure.

**A gate worthy of the village**
- **Asset-backed gatehouse.** New hand-finished PixelLab sprites provide matching stone-and-timber watchtowers and a dedicated central arch, with `CLAUDEVILLE` baked into the masonry instead of painted as runtime canvas text.
- **One coherent structure.** The arch, animated door leaves, and tower jambs now layer in architectural order; the connector follows the world's isometric axis and remains aligned in both open and closed states.
- **Stronger doors and warmer arrival.** Braced timber leaves replace the flat slabs, while paired gate braziers provide balanced light without a hanging lantern obscuring the entrance.

**The fortified boundary**
- **Continuous stone footing.** The waterfront wall now sits on cool-grey mortared masonry that matches the gate towers and nearby village buildings.
- **Purposeful timberwork.** Dark walnut panels, cross braces, calmer stake spacing, stone buttresses, restrained slate caps, ivy, and torch details give the palisade depth without competing with the village interior.

**Every villager stays grounded**
- **Accessory cells are isolated.** Hats and equipment are clipped to their owning animation cell during composition, preventing tall accessories from leaking into adjacent frames and being mistaken for another frame's feet.
- **Provider-wide protection.** The grounding correction applies to every agent model and accessory combination, including the GPT-5.6 villagers that first exposed the levitation bug.

---

## v0.24.0 — *Bells & Birdsong* · Jul 12, 2026

The village finds its voice. The old sound toggle played a fixed synth drone that ignored everything on screen; it is replaced by a reactive soundscape that scores what the village is actually doing — and a proper tune. Still fully procedural Web Audio: no samples, no assets, no build step. Sound stays opt-in and off by default.

**A town band, like the old games**
- **A songbook, not a loop.** The music layer is a small generative composer: four authored tunes (two daytime folk songs, two night lullabies), each with A/B sections over real chord progressions, assembled into varying forms (A-A-B-A, A-B-A-A, ...) with a pickup bar and a ring-out outro. Repeated sections vary — the lead swaps timbre or adds a phrase-end flourish — and the next song is always a different tune.
- **Three console voices.** NES-style 25%/12.5% duty pulse leads and a flute tone (proper band-limited PeriodicWaves), plucked arpeggio/chord accompaniment, triangle bass in root–fifth motion — plus delayed-onset vibrato on held notes, downbeat accents, and humanized timing.
- **Arrangements follow the day.** Brisk and bright at noon, slower at dawn, warm and an octave lower at dusk, minor-pentatonic lullabies at night. When day turns to night mid-song, the tune finishes with its outro and the night songbook takes over. Storms push the music back and let the weather speak.
- **One tonal center.** Every pitched element — songs, bed swells, every bell cue — shares the same pentatonic tonal center per phase, so nothing ever clashes.

**The world you hear is the world you see**
- **Weather is audible.** Wind gusts with the storm intensity and hushes on calm days; rain patter and droplets track precipitation; thunder rolls just after each visible lightning strike. Winter snowfall stays hushed — wind carries the scene.
- **Time of day is audible.** A dawn chorus of birdsong, quieter daytime birds, and summer-night crickets (two of them, arguing in stereo) that go silent in winter.
- **The village is audible.** A faint work-hum of wood knocks and hammer taps scales with how many agents are working; an idle village rests near silence.

**Moments ring, but never spam**
- **Governed one-shot cues.** Arrivals and departures get two-note bells, distress a low muted toll, recovery a resolving pair, council gatherings a three-bell pattern, plus an hour bell (08:00–20:00) and a rare aurora shimmer.
- **A central cue governor** — per-kind cooldowns, 4-second global spacing, max 6 cues per minute — structurally prevents v0.12's wall-of-beeps from ever returning. Excess cues are dropped, never queued.

**BGM mode — continuous town music, like the handhelds**
- **A second sound system, switchable in the top bar.** The AMBIENT/BGM button (visible while sound is on) swaps the reactive soundscape for continuous town BGM in the classic handheld tradition: the music never stops. Choice persists across sessions.
- **Five original town themes** built from analysis of classic game BGM: *Willowbrook* (gentle home-village), *Cobblemarket* (warm market street over constant eighth-note arpeggios), *Millwheel* (brisk workday with soft hats), and after dark *Starfall* and *Moonwell* (slow music-box lullabies with pad chords and long echo).
- **Seamless loops, rotating playlist.** Pieces loop gap-free 2–3 times, take one short breath, and hand over to a different tune; time of day picks the playlist, and a day tune finishes its loop before the night music takes over. Event cues ring over the score like game jingles, ducking the music briefly.
- **Console voicing.** Pulse-wave lead (music-box bell at night), pulse arpeggio/counter voice, triangle bass, whisper-level noise percussion — the classic four-channel layout.

**Controls & plumbing**
- **Volume slider** next to the sound toggle, persisted across sessions.
- **Ambience continues in Dashboard mode** — the audio director computes its own local-clock atmosphere when the World renderer is stopped.
- New events: `atmosphere:updated` (renderer snapshot broadcast) and `weather:storm-flash` (per lightning strike). QA helpers: `__claudevilleAudio()` exposes per-layer levels, `setLayer`, `cue`, `setVolume`.

---

## v0.23.0 — *Tides & Torchlight* · Jul 12, 2026

A visual overhaul of the village: the harbor gets its beloved flock back, the water learns to move, the seasons touch the ground, hats finally sit on heads, and the night gets dark enough for lanterns to matter. Six exploration scouts surveyed the renderer; everything below is procedural canvas work — no new sprite assets.

**The harbor flock returns**
- **One ship per commit again.** Docked commits render as individual ships (up to 15 per repo, was: collapse into stack sprites at 5) — you can watch the fleet grow as an agent commits. Stack sprites remain only as overflow.
- **The whole flock sails on push.** Departing ships always render individually: a 12-commit push casts off as a 12-ship flotilla, with ±12% per-ship speed jitter, serpentine sway, and a beacon flare on the channel buoy at cast-off.
- **Flagship leader.** The lead ship keeps a commit-count class hull with the repo heraldry and a fleet-count `N⚓` banner; every other commit is a skiff.
- **Living hulls.** Ships bob and roll (phase-seeded per ship, so the flock never moves in lockstep), flags and pennants wave — streaming harder as ships pick up speed — and skiffs vary by hull mirror, gunwale stripe, and deck crates.

**Living water**
- **Rivers flow.** Downstream flow streaks derived from the river polylines' direction — rivers no longer read as static teal ribbons.
- **The sea rolls.** Swell crests travel across tiles along the wave direction instead of twinkling in place.
- **Sun and moon glitter.** A deterministic sparkle field on open water: warm at midday, pale blue under the moon.
- **Waterfalls churn.** Breathing spray mist, foam dabs, and staggered ripple rings at the plunge pool.
- **The horizon breathes.** Distant-sea swell lines bob and drift, with a glitter column under the sun/moon.

**Seasons & vegetation**
- **The ground knows the season.** Terrain rebakes per season: snow flecks in winter, wide warm leaf litter in autumn, blossom dabs in spring.
- **Leaves fall from trees.** Drift particles anchor to the world — leaves and petals spawn from actual tree canopies, butterflies from flower patches — instead of raining uniformly over open sea and rooftops.
- **Wind arrives in gusts.** Tree sway is modulated by a spatially-phased gust envelope, so wind travels across the forest in waves instead of a metronome.
- **Hidden details surfaced.** The terrain generator's stone and mushroom tiles (tagged but never drawn) now render: pebble clusters in open grass, glowing-cap mushrooms under the northern canopy.
- **Real insects.** Butterflies flap procedural wings; fireflies pulse with a soft halo.

**Hats that fit**
- **Per-cell head anchoring.** Accessories stamp at each sprite cell's measured head apex, tracking facing direction and walk bob — no more floating, sliding headgear (was: one fixed anchor for all 80 cells).
- **No more hat teleporting.** Tool-driven accessories switch only after 20s of dominance; effort crowns still apply instantly.
- **No more shrinking villagers.** Body draw-scale now measures accessory-free bounds, so a tall hat no longer squashes its wearer.
- **Grounded, harmonized headgear.** Contact shadow under the brim, palette-trim tint toward the wearer's colors, and a cropped darkened back view when facing away.

**Night, light & weather**
- **Real darkness.** The night/dusk grade composites with `multiply` instead of a milky translucent wash — deep contrasty nights, golden dawns.
- **Lanterns that glow.** Light stamps draw additively with a hot inner core, punching through the dark; the large-viewport fast path regains a capped glow pass (it previously dropped all lights exactly when zoomed in at night).
- **Torchlit decor.** Lantern and brazier props get warm flickering night glows; fireflies now only spawn at dusk/night, with extra spawn points by grass and water.
- **Weather with depth.** Rain falls in three parallax layers, splashes land on the ground instead of the sky, winter precipitation falls as snow, and a dozen hot stars twinkle live over the cached night sky.

---

## v0.22.0 — *Warden's Rounds* · Jul 10, 2026

The wardens swept every district of the village: a broad repo-wide survey (8 parallel review agents + a live-app UX pass) picked the highest-impact fixes and polish, all landed in one round.

**Security & data correctness**
- **Path-traversal fix.** Claude session-detail resolution now realpath-contains client-supplied ids; `sessionId=../../../../etc/…` can no longer read arbitrary `*.jsonl`-suffixed files.
- **Account email restored.** `claude auth status` now emits JSON; the usage service parses it (with plaintext fallback), so `/api/usage` reports the account email again.
- **Quota staleness cap.** After 30 minutes without a successful quota fetch, the API stops serving a frozen snapshot as live data — mine reserves and visit throttling degrade honestly.
- **Gemini tokens & pricing.** Gemini sessions now report token usage (previously always $0.00) and price against a real Gemini rate table instead of falling through to Claude Sonnet rates.
- **Reasoning-token billing parity.** The browser cost estimate now includes reasoning tokens exactly like the server, so TopBar totals match `/api/sessions`.
- **`git push --delete` detection.** Branch deletions (`--delete`, `-d`, `:branch`) are flagged as deletions instead of appearing as ordinary pushes.

**Multi-agent & provider coverage**
- **Grok subagents parented.** Sessions spawned by Grok orchestrators are marked `sub-agent` and linked to their parent via on-disk `subagents/<id>/meta.json` (37 previously-flat villagers now group correctly).
- **Codex `custom_tool_call` support.** Tool history and "last tool" now surface custom tool calls — no more "No tool usage yet" on active sessions.
- **No more ciphertext in the village.** Codex `spawn_agent`/`send_message` inputs are summarized to their routing target/task name; encrypted `gAAAA…` blobs no longer render in bubbles or cards.
- **Grok & DeepSeek badges.** Dashboard cards and sidebar icons show their own provider identity instead of falling back to the Claude badge; Grok gets its cyan hue in-world too.
- **`ultra` tier everywhere.** The last two gaps (hero-portrait aura, Activity Panel level label) now recognize the GPT-5.6 `ultra` effort tier.

**World & dashboard polish**
- **Readable crowds.** Speech/status bubbles de-collide in clusters: bubbles stack into free slots (max 3 per cluster) with deterministic priority; extras collapse to a quiet ellipsis dot.
- **Human tool labels.** Orchestration tools read as activities — *Messaging*, *Waiting On*, *Spawning*, *Coordinating* — instead of snake_case, and low-confidence bubbles no longer end in `!?`.
- **Unique villagers.** The fallback name pool grew from 15 to 64 village-flavored names with collision-aware assignment — no more twin Leibnizes.
- **Dashboard card tidy-up.** Meta chips truncate with ellipses instead of sliding under the status pill.
- **Quieter, cheaper client.** Detail polling pauses while the tab is hidden (instant refresh on return), the "Server connected" toast only fires on true reconnects, and World relationship tracking drops a 3×-per-frame array rebuild.
- **Grok sprites rebaked.** `agent.grok.base` and `agent.grok.composer` regenerated at higher quality in the same cosmic-truthseeker lore Grok chose — consistent outfit from every angle, crisp cyan rim light; fixes the composer sheet's baked-background artifact. KDE widget stills refreshed.

**Perf & docs**
- **Claude session scan bounded.** Orphan/team-member discovery caches per-project listings on directory mtime (was: stat every historical session file every poll).
- **Docs sweep.** README version/API table (`/api/changelog`), gpt-5.6 in the troubleshooting cost-model list.

---

## v0.21.0 — *Celestial Vanguard* · Jul 10, 2026

The GPT-5.6 generation marches through the gate as a celestial warrior triad — Sol the radiant sun-warlord, Terra the earth sentinel knight, and Luna the moonlit skirmisher.

- **GPT-5.6 model identities.** `gpt-5.6-sol` / `gpt-5.6-terra` / `gpt-5.6-luna` get first-class identities (labels, minimap colors, dashboard emblems, context window, pricing) instead of falling back to the GPT-5.4 battle-engineer sprite.
- **Three new warrior sprites (PixelLab pro).** `agent.codex.gpt56sol`, `agent.codex.gpt56terra`, and `agent.codex.gpt56luna` are full 8-direction walk/idle sheets with signature runtime weapons: dawn greatblade, earthbreaker warhammer, and crescent moon saber.
- **Ultra reasoning tier.** The new 6th effort level (`ultra`, Sol/Terra only) gets its own radiant star-crest head overlay, aura, dashboard crest, and label — above `max`.
- **Subagent variant inference.** Codex multi-agent v2 spawns record the parent's model on every child; the Codex adapter now infers the 5.6 variant from the orchestrator's task naming (`/root/luna_*`, `/root/terra_*`), so spawned Luna/Terra agents wear their own colors.
- **GPT-5.6 pricing.** Static rates per announced API pricing: Sol $5/$30, Terra $2.50/$15, Luna $1/$6 per 1M tokens.

---

## v0.20.0 — *Starfall Gate* · Jul 9, 2026

Grok agents walk into the village as cosmic truthseekers — void-black coats, electric cyan constellation trim, and a wry starfarer smirk.

- **Grok CLI provider.** New read-only adapter for `~/.grok/sessions/` (`summary.json`, `updates.jsonl`, `chat_history.jsonl`) with `grok-` session ids, live tool/message parsing, reasoning effort, context-window occupancy, and git-event extraction from shell tools.
- **Cosmic truthseeker identity.** Grok maps to the new sprite class (`agent.grok.base` / `agent.grok.composer`), cyan minimap color, effort floor rings, and xAI pricing rates for cost estimates when token splits exist.
- **Manifest + palette.** `manifest.yaml` and `palettes.yaml` gain the void/cyan Grok palette and character prompts.
- **Grok sprites (PixelLab pro).** `agent.grok.base` and `agent.grok.composer` are full 8-direction walk/idle sheets (void coat, cyan constellation trim / swift scout). A procedural fallback baker remains at `npm run sprites:generate-grok` if PixelLab is offline.

---

## v0.19.2 · Jun 29, 2026 — Hotfix

- **Dependency advisory cleared.** Dev tooling and the browser-vendored YAML parser now use `js-yaml` 4.3.0, closing the moderate Dependabot alert surfaced after GitHub security scanning was enabled.

---

## v0.19.1 · Jun 29, 2026 — Hotfix

- **Canonical repo note.** The README now states that `TokenBrice/claude-ville` is the active maintained repository while it remains a public fork of `honorstudio/claude-ville`.

---

## v0.19.0 — *Guild Charter* · Jun 29, 2026

ClaudeVille opens a clearer front gate for GitHub visitors, contributors, and security reporters.

- **Public README front door.** The README now leads with the local/read-only promise, supported providers, zero-build runtime, current version, changelog link, and simulator-backed screenshots instead of a fragile external attachment.
- **Community trust files.** MIT licensing, contribution guidance, support routing, a security policy, and a code of conduct now live at the repo root so GitHub can surface the project health signals directly.
- **Structured GitHub intake.** Issue forms, contact links, a pull request template, and area/provider/status labels route bugs, provider parsing reports, widget issues, visual regressions, docs fixes, and feature requests into useful lanes.
- **Repository discovery metadata.** Package metadata, GitHub topics, the repo description, discussions, Dependabot alerts, and private vulnerability reporting are now aligned with the active local-first AI coding CLI dashboard.

---

## v0.18.1 — *Steady Gaze* · Jun 22, 2026

The World idle camera trades cinematic cleverness for a sturdier village watch — slower, simpler, and focused on where agents naturally gather.

- **Central-agent focus.** Auto-camera now scores live villager positions every few seconds, favoring the agent most surrounded by nearby agents with only small bonuses for active work and attention states.
- **Patient movement.** Ordinary idle moves use broad frames, long dwell windows, slow glides, no long-jump bridge shots, and no automatic zoom-in.
- **Stronger user control.** Manual camera input, selected-agent context, follow mode, reduced motion, and the Cinema toggle now all gate automatic movement before the director can request a glide.
- **Event cues kept simple.** Incidents, arrivals, releases, and failed-push incidents still use boxed `village:camera-cue` targets, with longer cooldowns and the existing glide grade passed through.

---

## v0.18.0 — *Quiet Watch* · Jun 21, 2026

The World camera becomes a **patient village lookout** — calm when the town is calm, quick only when something needs attention, and always ready to frame the action without a hand on the controls.

- **Action-first idle framing.** The idle camera now scores incidents, waiting agents, release moments, handoffs, building activity, arrivals, departures, and working clusters, then picks the most meaningful place in the village to watch.
- **Calmer cinematic pacing.** Separate urgency profiles let incidents preempt quickly while ordinary work and ambient views dwell longer, so the idle experience feels relaxed instead of restless.
- **Gentler movement language.** The camera now prefers pans over unnecessary zooms, keeps action in a comfortable safe zone rather than dead centre, and uses wide bridge shots for long jumps across the map.
- **Soft follow with memory.** Once focused, the camera eases after active clusters at a low speed, while recent agent and building activity lingers briefly so important spots do not vanish the instant a session quiets down.
- **Clearer control.** The topbar toggle now describes the feature as an idle action camera that frames live action, matching what the automatic view actually does.

Collected from commits `94071c0` through `20127cb`.

---

## v0.17.1 — *The Ledger* · Jun 20, 2026

The town banner becomes **one cohesive ledger** — compact, legible, and quiet where it should be.

- **Brand block.** `ClaudeVille` leads; version, FPS, and a live-connection heartbeat now share one quiet meta line beneath the wordmark instead of three competing chips, giving the bar back its horizontal width.
- **One family at the centre.** Tokens / cost / time fold into a single segmented **ledger tag** built to match the working / idle / waiting status tag, and the metric values move to the legible data face (Departure Mono) so the numbers read first.
- **Less to read.** The redundant 5h / 7d quota chip leaves the bar — those figures already live in the mine and the OS widget — while the living activity rail and reconnect sweep stay.

---

## v0.17.0 — *Lanternlight* · Jun 20, 2026

The village becomes **one lit place, breathing with its fleet** — and every new flicker of light, motion, or colour is a true word about a real session. A 50-item visual upgrade, distilled by a design council and built in dependency-ordered, file-disjoint waves.

### Coherence — one village, under pressure

- **One palette.** A single colour authority in `theme.js` (building accents, status set, provider hues) now feeds the world overlays, council rings, harbor, avatars, and the dashboard — the World and Dashboard finally read as two windows onto the same town.
- **Value hierarchy + grade.** A mark governor keeps the busy scene legible (the one errored agent is never lost in a crowd of twenty-four), and every overlay now tints toward the time-of-day grade instead of floating "day-cold" over a dusk scene.

### The world, lit and honest

- **Dormant promises wired.** Values the engine already computed and threw away now drive the scene: building **beacons breathe** together, **puddles / roof-glint / water-warmth** follow the weather to the ground, building fire **reflects on the night lagoon**, and the **whole sky storms when the fleet struggles** and clears to gold when it's healthy.
- **Forge & archive glow.** Molten light spills from the forge onto the cobble yard; lamplight leaks from the archive doorway when reading is heavy. A **Pharos searchlight** sweeps faster and shifts amber→red as distress rises.

### Legible at a glance

- **Glyph badges** replace the always-dark name pills, busy buildings fold their crowds into a **status tally**, labels **fade by zoom & density**, and overflow crowds raise a **heraldic standard** instead of silently dropping agents.

### Alive

- **Real body language** (distressed hunches, tired slumps, proud uprights), **working rituals at all nine buildings**, drifting **chimney smoke**, **token-flow motes**, **animated surf**, **cloud-shadow parallax**, directional **dawn/dusk shadows**, idle **gossip clusters**, and **seabirds with intent**.

### Epic moments

- **Director-driven cinematic camera** (frames parades, incidents, arrivals; aborts instantly on input), a **session-driven storm** with forked lightning, an **error distress arc** to the watchtower, an **opening establishing shot**, and an idle **Ken-Burns drift**.

### Surface polish

- Dashboard **reskinned to the village house style** with district washes and status rails, a **selection echo** that lights the same agent across panel/card/sidebar, an Activity-Panel **hero portrait** and **director scene-log ribbon**, a **topbar activity rail**, and **felt connection-loss** chrome.

*Built via the council-designed ClaudeVille Visual Upgrade Top 50 plan and an orchestrated, file-disjoint parallel build (23 waves). Runtime-verified — zero console errors across World and the 24-agent stress sim, `validate:quick` green; every motion feature ships a reduced-motion fallback. Per-item visual polish QA is ongoing.*

---

## v0.16.1 — *Moonlit Envoys* · Jun 19, 2026

Kimi's newer home is now part of the village, with its child agents and context usage visible alongside legacy Kimi sessions.

- **Kimi Code sessions** — ClaudeVille now scans `~/.kimi-code/` in addition to legacy `~/.kimi/`, reading indexed projects by session id or directory with `state.json` homedir and `config.update.cwd` fallbacks, main sessions, child agents, recent tools, user prompts, assistant messages, token usage, and git commit/push activity with tool-result success/failure metadata from the new wire format
- **Detail parity** — Kimi Code detail responses now carry the same resolved project path used by the session list, and recent tool rows include tool-result exit codes/stderr so failed shell commands get the same warning chips as Codex and OpenCode
- **Child-agent lineage** — Kimi Code `agents/<agent>/wire.jsonl` entries now appear as linked sub-agents, including nested child-to-child lineage from persisted `parentAgentId` metadata when Kimi provides it
- **Quiet parent continuity** — when a Kimi Code child agent is active but the main wire is quiet or missing, the main session remains visible with child-derived model/context metadata and parent detail lookups fall back to the newest child wire so sidebar grouping, tethers, and parent selection keep working
- **Context limits** — Kimi Code model config and per-session `config.update` aliases are read for context-window capacity, so session cards and details can show the same normalized token pressure as other providers before the first usage record arrives
- **Usage normalization** — Kimi Code `usage.record` token fields now tolerate both camelCase and snake_case spellings before being normalized into ClaudeVille's shared input/output/cache counters
- **Live config watching** — legacy Kimi and Kimi Code config files are now part of the watch set, so display-name and context-limit changes refresh through the same near-live path as session updates
- **Detail lookup hardening** — Kimi transcript details, indexed session directories, and child-detail fallback paths now verify resolved paths stay inside known Kimi session roots before reading or trusting them
- **Lunar Kimi look** — the Kimi villager sprite has been refreshed from a horned executor into a lunar oracle silhouette that better matches the provider's softer moonlit identity

---

## v0.16.0 — *Home Waters* · Jun 15, 2026

The village gains a memory of its **people** and its **place**: the bonds it has always quietly tracked become visible, and your repositories surface as named anchorages out in the harbor.

### Kith — relationships made visible

- **Kinship panel** — selecting a villager now shows a *Kinship* section listing their allies and acquaintances, warmest first: each bond shows a tier badge, the meetings / chats / shared-commits behind it, and how long since they last worked together. This surfaces the affinity the village already computed (and persisted across sessions) but never displayed.
- **Ally tethers** — when long-standing allies idle near one another in the world, a warm thread is drawn between them, the visible counterpart to the parent/child family tethers.

### Home — repos as harbor anchorages

- **Repo anchorages** — every active repository (one with a live agent, or with commit ships in the harbor) now gets a persistent **anchorage** in the harbor sea: a crest buoy in the repo's signature colour, a name label, and a softly tinted patch of water. Busy repos read as lit and lively; quiet ones dim. The harbor becomes a glanceable map of which projects are alive.
- **Overflow anchorage** — when more repos are active than the harbor has slots, the remainder fold into a single "+N" chip rather than being dropped silently.
- **House colours** — each villager on the mainland wears a faint ground ring in their repo's colour, tying the agents at the forge, archive, and mine back to their home waters offshore. Repo identity is a layer *over* the activity metaphor — agents still walk to buildings by what they are doing.

---

## v0.15.0 — *The Living Village* · Jun 15, 2026

A two-part release that makes Claudeville cohere *and* come alive: every landmark rebuilt to one art standard, then the world between them filled with flora, fauna, and a real coastline.

### Buildings — harmonized

Every building was rebuilt to one art standard — cool stone, slate-blue roofs, painterly shading, and a grounded base under each — so the village reads as one place instead of a patchwork.

- **Rebuilt landmarks** — the Task Board (now an open-air quest board, not a cottage), Code Forge (slate roof, glowing furnace), Token Mine (cyan ore veins on a proper isometric base, no more hexagon), Pharos Lighthouse (taller, cool stone, no more washed-out lilac), and Research Observatory (now grounded, with its live clock hands re-aligned) were regenerated to a new building style contract
- **Everything is grounded** — each building sits on a baked isometric base tile; nothing floats anymore
- **One rendering path** — buildings are now single-image sprites (the old tile-grid `composeGrid` system is retired), simpler to generate and validate
- **Single style source** — the sprite bake script reads its style and prompts from the manifest, so there is one source of truth
- Regenerated buildings no longer render inside a grey rectangle (their transparent backgrounds are keyed out)

### Atmosphere & life

The world between the buildings now feels alive and tended, and the island reads as a real coastline.

- **Living ground.** The grass between buildings is no longer a flat fill: a procedural micro-detail layer bakes pebble and soil flecks, moss into the cobble joints, leaf litter under the northern canopy, and worn dirt where grass meets the roads — with wildflowers dabbing the meadows in colour.
- **Flower meadows & gardens.** New flower-clump scatter blooms across the lived-in districts, plus cultivated plants — flower beds, planters, and hedges — framing the civic plaza, the gate avenue, and the workshop row.
- **Butterflies by day, fireflies by night.** Summer ambience now drifts butterflies over the village while the sun is up and fireflies after dark.
- **Songbirds & waterfowl.** Songbirds flit on looping paths between the trees of the inhabited belt; ducks paddle the calm lagoon and herons wade at the shoreline — the land and lagoon now carry the same life the open sea always had.
- **A real coastline.** Beyond the walls the flat void is gone: a distant sea now stretches to a hazy horizon, tinted to the time of day, so Claudeville sits on a coast rather than floating on nothing.
- **The wall, lit and overgrown.** The southern palisade gained mounted torches with warm light, trailing ivy, and shrubs at its footing; the gate is now framed by flanking fire-baskets.

### Fixes

- Clustered agent **name tags no longer overlap** — the label de-overlap was measuring each tag at ~60% of its real pill width, so neighbouring name pills collided on the same slot (e.g. two "RATE-LIMIT WATCH" tags mashing over the Mine). The width estimate now matches the rendered pill, so close tags stack onto clear, separated slots while distant ones stay put.

---

## v0.14.0 — *Deep Reserves* · Jun 15, 2026

The token limit indicator becomes a place in the world: the Token Mine now shows how much limit is left as ore in the ground, and the crowded top bar gets a slim chip in place of its twin progress bars.

- **Mine reserves** — the mine renders remaining 5-hour limit as a stockpile of glowing ore crystals over a five-segment gauge, across five tiers from brimming to depleted. More limit left means a richer, brighter mine; a depleted reserve raises a pulsing red warning (with a static reduced-motion fallback)
- **Slimmer top bar** — the twin 5H/7D quota progress bars collapse into a single compact chip that still reports both windows' usage (the familiar figures), colored by whichever window sits closest to its limit, so the readout stays available in Dashboard mode too
- **Top bar tidy** — the redundant subscription tier and message-count chips are removed, the working/idle/waiting counts merge into one segmented status tag, and the LIVE indicator tucks neatly under the ClaudeVille wordmark
- **Consistent signal** — the mine glow and the building signal label now speak in terms of reserves remaining rather than usage pressure

---

## v0.13.0 — *Hearthsong* · Jun 14, 2026

The village gets a calmer sonic backdrop. v0.12's per-event beeps are replaced by a gentle procedural ambience that stays local, opt-in, and off by default.

- **Gentle ambient bed** — the sound toggle now starts a small Web Audio graph with warm low pads, filtered air/water texture, and quiet bell tones. There are no samples, build steps, or external assets
- **No reactive pile-up** — agent updates, tool calls, and village scenes no longer spawn sounds, so busy sessions cannot turn into a wall of beeps or motifs
- **Safer audio lifecycle** — ambience fades in and out, pauses when the tab is hidden, resumes only after a user gesture, and keeps the top-bar opt-in behavior from v0.12

---

## v0.12.0 — *The Grand Faire* · Jun 14, 2026

ClaudeVille gets a village-wide stage manager. The world now turns routine CLI state into short readable scenes while keeping the app local, opt-in, and smooth.

- **Village Director** — a bounded scene controller now coordinates team huddles, handoff trails, arrival/departure sparks, incident rings, release parades, building signals, and work-driven weather nudges
- **Last-minute replay** — World mode can show the past 60 seconds of agent movement as lightweight trails, with `R` toggling the view and a quiet screen badge while replay is active
- **Inspectable buildings** — building mode now opens with a Signal panel that summarizes load, queues, inbound routes, recent tools, and Director events before the occupant and state rows
- **Buildings feel busier** — footprints pulse with load pips, while the mine, forge, command center, harbor, and watchtower gain status-specific markers driven by existing presence, quota, and harbor state
- **Optional sound** — the top bar adds an opt-in Web Audio toggle; audio stays off by default, waits for a user gesture, and plays subtle cues for agent and village events
- **Final polish** — label text snaps to whole pixels for crisper unzoomed rendering, and sidebar header type now respects the 10px legibility floor

---

## v0.11.0 — *Watchtower Bells* · Jun 14, 2026

The village gets clearer signals, richer dossiers, and faster world controls. This release combines the UI legibility pass with a full world/dashboard enhancement wave.

- **World signals sharpened** — waiting-for-user agents now read as amber `INPUT`, errored and rate-limited agents route to the watchtower, low-confidence tool bubbles show `?`, and mood posture adds subtle tired/proud body language
- **Keyboard world control** — Tab cycles agents, arrow keys pan, `+/-` zoom, `F` recenters, and `Esc` deselects in World mode
- **Activity panel deepens** — mood, last-active, PLAN/ACT mode, cache write, cache hit ratio, harbor logs, chronicle dossiers, team message edges, building purpose/capacity, and two-agent pin comparison are now visible
- **Dashboard attention chips** — cards show last-active age, non-zero tool exit codes, clickable parent lineage, and section health counts rate-limited / waiting-for-user sessions as attention
- **Village metaphors extended** — mine lore, winter snow, chronicler pilgrimages, status-colored crowd clusters, forge refactor monuments, and richer building semantics make state easier to read at a glance
- **World render economy** — reused spatial-pair scratch collections, cached water/shore visibility, throttled crowd summaries, and render-mode-aware ritual pose sync reduce hot-path work

---

## v0.10.0 — *Fair Hand* · Jun 14, 2026

A legibility and restraint pass across the whole interface. The pixel font stays where it belongs (the village, the brand), and the data you actually read gets a clear hand.

- **Two-face type system** — `Press Start 2P` is now the display/brand face only; a new self-hosted companion, **Departure Mono**, carries all dense data (panel values, tool history, messages, dashboard card bodies, the agent list). A fixed type scale enforces a 10px floor, so nothing renders sub-legible anymore
- **Design-token foundation** — shared surface, elevation, spacing, divider, and focus-ring tokens in `reset.css`; a single global focus ring replaces the inconsistent per-control styles
- **Lighter chrome** — removed the duplicated second decoration pass ("refinement layer" blocks) that every surface carried; topbar, sidebar, dashboard cards, and the activity panel now use one consistent, token-driven treatment
- **Activity panel rebuilt** — leads with one plain-language line of what the agent is doing; the rest of the journey (route, reservation, breadcrumb, goal) moves into a collapsed "More detail" disclosure. Redundant rows removed, consecutive-duplicate breadcrumbs collapsed, and raw reason codes suppressed. Meta and token cells use compact `label · value` rows
- **Topbar tiered** — one unified chip style; status badges read as primary, with FPS and version quieted into a calm tertiary cluster
- **Sidebar** — a live filter input plus collapsible grouping of workflow subagents (collapsed by default), and a far more legible agent list
- **Minimap removed** — the parchment overlay is gone; pan and zoom are unchanged, and the per-frame draw returns canvas budget
- **Toasts** no longer overlap the open activity panel

---

## v0.9.1.1 · Jun 11, 2026 — Hotfix

- Restore the World canvas backing-store budget so unzoomed harbor signs and other pixel text render at full desktop resolution again

---

## v0.9.1 — *The Chronicle* · Jun 11, 2026

The village gets a memory. Click the version chip to browse the full history.

- **In-app changelog viewer** — `GET /api/changelog` serves `CHANGELOG.md`; clicking the version chip opens a wide modal with styled release headers, named entries, and dimmed hotfix rows
- **Markdown renderer** — inline parser in `TopBar` converts the changelog format to HTML (version chip, release name, date, bullet lists, bold/italic/code)
- **Version bumped** — `index.html` and `package.json` corrected from v0.1 to v0.9 to reflect actual project history
- **Agent docs** — `CLAUDE.md` / `AGENTS.md` updated with a `## Changelog` section instructing agents to prepend an entry and update version locations before pushing

---

## v0.9.0 — *Swift Roads* · Jun 11, 2026

Performance pass targeting a stable 50 fps in World mode.

- FPS counter added to the top bar next to the version chip
- Sky aurora/fog layers composited into a cached frame running at 5 Hz instead of redrawing every tick
- World canvas budget reworked to sustain 50 fps under load
- Selected-agent camera follow tightened, reducing overdraw on zoom
- Fable sprite regenerated in pro mode for cross-direction consistency

---

## v0.8.0 — *The Mythweaver* · Jun 9, 2026

Claude Fable joins the village. A 37-task upgrade swarm lands foundational improvements across the stack.

- Claude Fable: new mythweaver sprite class and model identity
- WebSocket delta broadcasting: server now pushes only changed fields
- Harbor housekeeping: stale repo-only entries expire; pushed-branch state correctly clears

---

## v0.7.1.1 · Jun 8, 2026 — Hotfix

- Expire stale harbor entries for repo-only sessions
- Fix pushed-branch harbor state not clearing after merge

---

## v0.7.1 — *Swarm Council* · May 28, 2026

Workflow-mode swarm agents become first-class citizens in the village.

- Workflow-mode swarm agents visible in World and Dashboard views
- DeepSeek agents assigned the rogue/archer sprite class
- Agent label clutter reduced in World view

---

## v0.7.0 — *Guild Halls* · May 22, 2026

Internal structure reorganised into clear guilds; no user-facing features, all user-facing reliability.

- Server routing consolidated into a single layer
- Shared adapter session utilities extracted; session normalisation deduped
- Domain helpers simplified
- Widget display pricing moved server-side via `/api/perf`
- Smoke and sprite utilities shared across scripts

---

## v0.6.2 — *Harbor Lights* · May 18, 2026

Follow-up pass after the Living World swarm: movement polish and git-event enrichment.

- Harbor now refreshes on git state changes and emits push events from transitions
- Agent movement and journey detail improved; mine crowding eased
- Git harbor event semantics expanded (force, pull, fetch, rejected)
- World visual validation and render polish pass
- Unused settings panel removed

---

## v0.6.1 — *Rogue's Arrival* · May 17, 2026

OpenCode and DeepSeek agents join the village under the rogue sprite class.

- OpenCode/DeepSeek provider adapter and session support
- DeepSeek model identity mapped to rogue sprite

---

## v0.6.0.1 · May 17, 2026 — Hotfix

- Fix boot stall when composed sprite cells are missing
- Fix Sky subscriptions lost across World/Dashboard mode toggles
- Fix chat ellipsis and idle bob animating when `motionScale` is zero
- Fix RATE_LIMITED/ERRORED/WAITING_ON_USER not surfaced in dashboard and sidebar
- Fix agent nameplate and indicator glyphs too small at unzoomed level

---

## v0.6.0 — *The Living World* · May 17, 2026

A coordinated 37-agent swarm brings the village to life. Weather, sky events, animated buildings, agent personalities, and a full git-event harbor.

**Sky & weather** — aurora on push; shooting star on subagent completion; crepuscular rays at dawn and dusk; sprite rain impacts; `SeasonalAmbience` module

**Chronicle** — release fireworks, milestone banners, weight-tier milestone stones

**Harbor** — force-push, pull, fetch, rejected, and cancelled push support; lighthouse beam coupled to active push signal; dock layout memoised

**Buildings & scenery** — presence-driven windows, lights, and emitters; 10 hand-placed props across workshop, civic, gate, and arcane districts; phase-coupled water palette; Forge and Mine smoke plumes; foliage sway, watchtower gull, fog beam

**World events** — Archive reads; Portal preview/active state; Observatory clock spin; building detail panel via `building:selected`; team sash, archive fade, heraldry shields

**Agents** — role hats, status glyphs, emotes, and stance per identity; plan-mode indicator, retry glyph, idle stroll, stop-and-look; family tether + family plaza; team-gather choreography; cash-out walks, quota-throttle intent, slot bonus

**Domain** — `RATE_LIMITED`, `ERRORED`, `WAITING_ON_USER` statuses; `pull`/`fetch` adapter types; force flag; push stderr capture

**Portal** — subagents spawn at obelisks and dispatch/return through the Portal; Task→Portal ritual; chat resolver

---

## v0.5.1.1 · May 5–16, 2026 — Hotfix

- Fix visit tiles not spreading around busy buildings
- Agent action bubbles now show history and longer status text; stale actions expire
- Fix subagent detection failing under long-running parent sessions
- Warn once (not per-poll) on team-membership collision

---

## v0.5.1 — *On the Road* · May 3, 2026

Agents learn to navigate the world with purpose.

- Agents route along authored roads instead of straight-line walking
- Related agents cluster at the same building
- Agents face buildings on arrival and add idle fidget animations

---

## v0.5.0 — *The Far Shore* · May 1, 2026

Kimi joins the village, arriving from distant waters.

- Kimi provider: server adapter, character sprite, widget cost mapping, model identity in World and Dashboard

---

## v0.4.2 — *Island Heart* · May 1, 2026

The central plaza transforms into a lush tropical island.

- Central plaza converted to island interior with koi pool; roads rerouted around it
- Koi fish school sprite added to the island pool
- Sign and label readability polished; repo label color contrast improved
- GPT-5.3 Codex sprite identity mapping fixed

---

## v0.4.1.1 · Apr 29–30, 2026 — Hotfix

- Fix pending ships escaping the commit lagoon bounds
- Fix harbor ship overcount on active push events

---

## v0.4.1 — *The Gates* · Apr 29, 2026

The village gate is rebuilt from scratch and the harbor grows into a living shipping lane.

**Gate** — stone-on-wood hybrid tower with teal roof; carved timber lintel, plaque, iron lantern; road threads through the arch; lantern registered with `LightSourceRegistry` for night ambience; doors open/close driven by gate transits and proximity

**Harbor** — ship departures distributed along map edge lanes; commit lagoon handoff animated for busy traffic; portal familiar rituals added

---

## v0.4.0 — *Illuminated* · Apr 26, 2026

Every pixel hand-crafted. The canvas renderer is rebuilt end-to-end on a pixel-art sprite pipeline.

- Sprite primitives: `AssetManager`, `SpriteSheet`, `SpriteRenderer`, `Compositor` (palette swap with ΔE tolerance + accessory overlay)
- `TerrainTileset`: Wang-tile neighbor mask + isometric transform
- `BuildingSprite`: full `BuildingRenderer` API parity, Y-sorted interleave with agents
- `AgentSprite` migrated to sprite blits; integer HiDPI scale; camera translate snap; anti-aliasing off
- Camera zoom clamped to integer steps {1, 2, 3} for pixel-perfect output
- PixelLab MCP integration — `manifest.yaml` as single source of truth; `npm run sprites:validate`
- Aggressive sprite cache headers (public, immutable, 1 year); `pixelmatch` visual-diff smoke script

---

## v0.3.0 — *Harvest Grounds* · Apr 25, 2026

The village gets its land. A handcrafted map replaces the blank canvas.

- `SceneryEngine`: authored water polylines rasterised to tile grid; deep-water tint
- Bridges generated where roads cross water; rendered on minimap
- BFS pathfinder routes agents around water and building footprints
- Trees, boulders, bushes, and grass tufts from authored cluster data; Y-sorted with agent occlusion
- Harbor district: lighthouse, sea basin, docks, props
- Claude session names surfaced in the village; long names wrapped in agent tags
- Distinct Codex model visuals; shared token normalisation; session detail caching

---

## v0.2.1 — *The Living Record* · Feb 23, 2026

Activity counts become truthful.

- Session activity stats now calculated live from `history.jsonl` instead of static snapshots

---

## v0.2.0 — *The Town Crier* · Feb 19–23, 2026

The village learns to watch in real time.

- WebSocket stability: error handling and exponential reconnect back-off (PR #1)
- Agent realtime activity panel: camera follow, conversation animation, token usage display (PR #2)
- Claude usage dashboard: account info and quota surfaced in the top bar
- macOS menu bar widget polling `/api/sessions` and `/api/usage` every 5 s

---

## v0.1.1.1 · Feb 18, 2026 — Hotfix

- Fix Codex and Gemini adapters to match actual session data formats

---

## v0.1.1 — *Three Kingdoms* · Feb 18, 2026

Claude is no longer alone. Two new providers join on day one.

- Codex CLI provider adapter
- Gemini CLI provider adapter

---

## v0.1.0 — *The Founding* · Feb 18, 2026

The village is established.

- Claude Code session visualisation: active agents rendered on a canvas world
- Static HTML/CSS/vanilla ES modules; Node.js server on port 4000; no build step
