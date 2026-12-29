# World Visual QA Checklist

Use the maintained local server at `http://localhost:4000` and deterministic `?sim=1&scenario=<id>` fixtures (`WorldScenarios.js`, plus `perf-<N>-agents`; unknown IDs fall back to `mixed-tools`).

- **Renderer:** Hardware Chromium defaults to WebGPU; pass `&renderer=webgl`, `&renderer=canvas`, `&renderer=webgpu`, or `&postfx=0`. Confirm active backend on `Shift+D` row 1 or `window.__claudeVilleApp.renderer.worldRendererMode`. Plain headless Chromium uses Canvas. Check visual changes on all three backends.
- **Pinning:** `__claudeVilleAtmosphere.setHour(h)` pins hour; `setTimelineKnots([{ minute, type }, ...])` (`clear`, `partly-cloudy`, `overcast`, `rain`, `fog`, `storm`) pins timeline history so ground state integrates it (`setWeather` is live-only; `clear()` resets). Dates use Playwright `page.clock.install(...)` pre-navigation. Camera: dock **FREE**, then `window.cameraSet({ x, y, zoom })`. Reduced motion: emulate `prefers-reduced-motion: reduce`.

## The Lamplighters

Run isolated checks from repo root (`visual:capture` needs hardware WebGPU; compare two fresh directories before accepting golden updates):

```sh
node scripts/smoke/lamplighters.mjs
npm run verify:render
run_dir=$(mktemp -d)
npm run visual:capture -- --out="$run_dir"
npm run visual:gate -- --candidate-dir "$run_dir"
```

Default capture records 6 cases at `1920×1080` (noon/night controls + 4 Frontier cases: night bells, winter snow, dense-100 noon, dusk Harbor). Candidate `--out` dirs retain `scene.png` and `emission.png` for local debugging, while tracked `claudeville/visual/golden/` keeps only `composite.png`, `attribution.bin.gz`, and compact `meta.json`. Optional 00:49 swarm check: `npm run visual:capture -- --scenarios=dense-100-night-frontier --out="$(mktemp -d)"`.

- Inspect full shell for names, requests, and focus (WebGPU composite omits text overlay). In interaction smoke, verify a reader keeps the bell through selection, resumes with one book, and drops the bell under both motion settings.
- Check Command queue against firelight, message sender beside recipient, and Archive open folio staying put while leaves swing (`node scripts/sprites/bake-thresholds.mjs && npm run sprites:atlas-bake`).
- Schema 2 checks label collisions plus head/chest probes on selected/action-needed actors (head also checks scenery); inspect hands, hats, and other actors visually.
- Verify animated routing budget with `node --test scripts/tests/w0-b.flow-fields.test.mjs`.

## Frozen Renderer Baselines

- Read [`rendering-baselines.md`](rendering-baselines.md) before renderer, trail, PostFX, atmosphere, or material changes.
- Capture deterministic stills with `npm run visual:capture` (`--backend=webgpu`, `--backend=webgl`, `--backend=canvas`, or `--backend=canvas --postfx=0`) and compare via `npm run visual:gate -- --candidate-dir <dir>` (WebGPU parity is gated by `npm run smoke:webgpu-parity`). Never compare forced-FULL with adaptive levels without reporting both.
- Include full hardware/driver/OS/viewport/DPR/zoom/power metadata on any performance claim.
- Run `npm run world:benchmark-trails` after trail/camera/cache changes: manual pan, follow, and director glide must produce zero historical trail-cache repaints.

## Baseline

- `no-agents`: stable building labels, idle harbor, zero empty-state or console errors.
- `one-working-agent`: readable name, tool, route/trail, and completion state.
- `mixed-tools`: read, edit, bash, web, plan-mode, chat, retry, and subagent cues stay distinct.

## Crowd And Relationships

- `dense-24-agents` / `dense-100-agents`: ≥ 20 selectable in dense-24; readable labels, trails, culling, and terrain cache.
- **Cohort auras (`W7.11`):** At widest zoom, each working building with ≥ 2 standing members shows one district-accent ground aura and ≤ 1 `+N` tab; `window.__agentCrowds().clusters` `cohort` + cell counts ≤ visible bodies.
- **PR cutter (`W7.9`):** `git-harbor` with `pr` create/merge: open PR moors a cutter with parchment pennant above repo flag on outer roadstead; merge sails it to quay; pull/fetch carries crates and no parchment pennant.
- **Thoughts (`W3.1–W3.7`):** Dense/live speech on WebGPU & Canvas: ≤ 8 columns (selected/hovered always admitted), zero overlap (except focused least-overlap fallback), history rows only at ≤ 4 speakers or focused, displaced/lifted heads carry elbow leader (under neighbouring bubbles) + distinct 3-cell speaker tag (`01L`..`04F`, `AT2`) + repo pennant chip; pixel-cut plates (reasoning = 2 puffs, speech = notch, wait = `turn-sand`); `×N` only on identical columns; nothing paints over thoughts.
- **Prop density:** Focal `prop.plazaFountain` + Archive `prop.archiveCistern` clear of `COMMAND_QUEUE` and bridge landings; clear gate avenue; no trunks past shoreline; ≤ 3 props within 1.5 tiles outside farm/beer garden; continuous night lamp chain.
- `team-gather` / `parent-subagents`: readable clusters/chat pairs; clean child departure cleanup.
- **`council-fleet` (`FK-8`):** Lead pending `Poll` with 20 crew folds behind `20 crew` in sidebar (9 rows; unfolded names wrap at 240 px); every live member wears outlined squad notch legible on grass at z1 day/night.
- **`your-move`:** 7 finished leads sit under stone `YOUR MOVE` plates (no beacon, static), never over `NEEDS YOU` (`Bellkeep · Asked you a question` from second 1); `A` frames both urgent agents then cycles Bellkeep → Anvil → Ledger; Scribe/Mason wear blue/orange inner harness courses across all backends.
- `building-inspection-replay`: Command opens selected, replay active, selected route lines stronger than hover previews.

## Harbor And Git

- `git-harbor` / `failed-push`: commit, push, fetch, pull ships readable; failed/rejected push never looks like a landed departure.
- **Release sails (`8.2`):** `release-parade` at `1920×1080`, `1600×900`, `5120×1440`: sloop reveals at east-arm slip in 4 whole-texel Bayer steps, hoists gold pennant in 3 steps, flashes 1-frame cream rim on peal note 0, casts off bow-first (≤ 30° below screen-right) with 2 foam chevrons as gold crown blooms above pennant staff (off chrome/plaques) and Bayer-dissolves, carrying crown seal past buoys; Harbor top pennant turns gold until midnight. Verified tag push (`v1.2.0`) plants release; branch push and `failed-push` show none; reduced motion holds tied-up sloop + static seal.

## Director Incidents And Signals

- `waiting-on-user`: `NEEDS YOU` plate (edge-docked off-screen), top-bar indicator, inspectable in Activity Panel.
- `quota-rate-limit`: Mine incident & Signal rows; weather stays `weather.cause === 'timeline'` identical to `no-agents` (same for `many-waiting`, `failed-push`).
- Building hover shows light route preview; click promotes to selected routes & Signal panel; `R` toggles 1-minute replay.

## Occlusion And Selection

- Click empty ground deselects, closes panel, stops follow; removing an open agent keeps read-only details and stops polling.
- `selected-behind-building`: selected agent x-rays through split building; deselected body/name/marks hide while lifted thought + tag + roofline leader stay visible on both backends.
- Selection visuals stay synced across select/deselect and World ↔ Dashboard toggles.

## Building Ground Integration

- `npm run world:validate-buildings` passes for all 9 types; capture via `verify:render` / hardware `visual:capture` + `visual:gate`.
- `Shift+D` overlay: cyan footprint, white anchor, magenta canvas, yellow `horizonY`, red contact/shadow, green entrance; `Shift+O` shows pathfinding (both blocked inside inputs/modals/popovers).
- At z1/z2, no raised perimeter/pad outside land footprints; roads meet thresholds; shadows begin under mass; Harbor uses piling/water contacts, Lighthouse a quay, Portal a stair dais.
- Verify selected agents behind and in front of each split sprite across clear day, fixed night, and reduced motion at z1/z2/z3 (≥ 1280 px wide).

## Atmosphere And Motion

- **Weather truth (`0.2`, `V3`):** Timeline-only `resolveWeather`; zero agent/mood/director/push/Chronicle effect on sky, clouds, rain, fog, wind, sea, grade, birds, or drift; letterbox bars neutral brass (`#b8893f`); winter snow falls only when timeline precipitates.
- **Ambient life (`W6`, `W0.2`):** `npm run world:validate-ambient`; verify dawn/noon/dusk/night × all 6 weather types in Jan/Apr/Jul/Oct (storms roost gulls, ground songbirds); `Shift+D` ambient block matches `__claudeVillePerf.ambient()`; clear daytime `lone-cloud` absent at night/overcast/rain/squall/MINIMAL/reduced motion.
- **Land night magic:** 23:00 clear Jul 15 & Oct 9 (z1 island, z3 Mine/ash islet on WebGL & Canvas): fireflies below T1 salience, pale-teal ash motes, cyan/mint Mine crystals (foreground-carved, no idle tunnel lighting); all absent at noon; rain suppresses fireflies, storms suppress both; reduced motion holds ash motes + crystals only (`night-land-magic.test.mjs`).
- **Water & horizon life (`W6.5`, `W6.7`):** `node --test scripts/tests/water-life.test.mjs`; force via `__claudeVilleAmbient.force('heron-relocation' | 'whale-spout' | 'dolphin-pod' | 'far-gull-wisp' | 'distant-shower', s)`. Check upwind roosts/herons (`QW-2`, storm `windX: -1.3`), downwind rain livestock (`QW-3`, cow east only), duck dusk/night banking, fish staying in water, 6 `FAR_SEA_STATIONS` clear of Terrace/props/ship lanes/slip across WebGPU & Canvas (distant shower on horizon only; no sails/ships; none under reduced motion).
- **Fog, mist (`LA-7`, `MS-1`, `MS-2`), rain (`RN-1`) & lightning:** Clear nights use light aerial haze (`0.06` at z1, `0.35` start). World-locked stepped fog banks thin over land (`LA-7`) with no overcast midday sea blotches. With `ms1`/`ms2 > 0` (GPU FULL/REDUCED), banded low mist (including clear-night water mist `0.32` / land `0.08`, silver-indigo water tint, `MistHalos` on misted/wet lamps) covers water/quays/wall bases while roofs, crowns, and masts stand clear; zero map-edge seam. With `rn1 > 0` (GPU FULL/REDUCED, pinned via knots), z2 streaks pass behind Lighthouse/Archive fronts, splashes hit open ground only, labels stay on top; MINIMAL/Canvas keep overlay. Pixel lightning bolt hits open sea or ends in sky; exposure flash steps `0.30 → 0.035` (+ `0.16` re-strike); flat sun disc hides in storm.
- **Wind (`C-W3`):** Trees, smoke, rain lean, cloud shadows, and horizon clouds agree; storm flattens smoke & doubles cloud drift; fog holds gusts still.
- **Ground remembers (`5.2`, `C-W2`, `GW-1`–`GW-3`, `WX-1`, `BI-5`, `EY-3`, `EY-5`, `EF-6`):**
  - Pin rain ending 14:00: wet + puddled at 14:30, puddle cores at 15:15, dry ~16:00, identical after reload; puddles on paths/paving only, never brightest.
  - Dry January shows bare winter ground. Clear Nov–Feb night (`frost-melt.test.mjs`): frost rises in quarters 22:00→01:00 (`EY-5`), holds through night, thaws after real sunrise sun-side first while lingering in casts/wall AO, gone by solar noon; `gw3 = 1` lays solid patches (none under shelter).
  - `gw1`/`gw2 = 1`: streets wet/dry along drying order with dry aprons under eaves/crowns and cool paving sheen; night lamps lay broken columns on wet paving/puddles dimmer than attention marks (WebGPU = WebGL2; Canvas uniform). `wx1 = 1` allows 21:00–07:00 rain (`weather-truth.test.mjs`).
  - Snow lies under open Taskboard frame (`EY-3`, 2027-01-15 z2 tile 25,35), never over doors/banners/plates. `EF-6`: body still 6 min at snow bucket ≥ 1 (z2/z3) wears 1-course snow cap on brims/hoods/pauldrons, cleared on movement.
- **Reeds (`BI-6`):** `node --test scripts/tests/reed-beds.test.mjs`; z2 lagoon south shore (`12,13`) bows 1 texel downwind on gusts, still in fog/reduced motion; walkers north pass behind.
- **Roofs (`5.2`, `6.6`, `EN-6`):** December snowfall fills slate course lips (1–3 rows/quarter, full roof w/ joints at 4, eaves bare) + silhouette caps; dry winter bare. Rain adds 1 px `wetSlate` ridge/verge + 3–4 eave drips (off in reduced motion). **`EN-6`:** Clear Sep 22 17:30/18:30 (Belgrade) lights ≤ 16-texel static sunward slate-edge run on sunlit pitches only (no shaded/turned pitch, absent at noon/overcast/rain/snow; never darker than wet course post-storm), matching across WebGPU, WebGL, and Canvas.
- **Sky (`5.7`, `5.8`, `LA-6`):** Three-strip stepped cumulus deck above horizon only on survey/opening. Clear IMO peak night (Aug 12): 2 px cell meteors every 20–70 s. 20 min post-rain sun < 42°: 6-band stepped rainbow (none after snow). `LA-6`: rare clearing places bow on far sea north of island (sky bow yields); rare aurora night lays broken teal sheen on far sea (readable at z1 2508 px).
- `storm-night-reduced-motion`: no lightning/flash; fog, clouds, and gusts hold still.

## Frontier Instruments

- **READ (`B` / dock):** Occupied plaques show `READ_VERBS` rows whose counts sum to top-bar working count; release restores names without moving camera/selection.
- **Postcard (`P`, `XP-5`):** Downloads PNG with static toast, zero flash, caption band intact, zero text/labels/chrome (T1 beacon without plate stays); check all 3 backends (`npm run smoke:postcard`).
- **Attention (`A`):** Frames all action-needed agents or prints exact `N waiting outside view`; suppresses non-selected speech bubbles while keeping all primary marks.
- **AMBIENT (`FREE | AUTO | AMBIENT`):** Cycles active-district wide → busiest work cohort at medium (`20–30 s` holds, factual lower-third captions) → wide; wheel revokes and shows hollow gold resume pip (never timer-rearmed); `cv-ambient-standing` persists across reload and Dashboard return until FREE/AUTO; reduced motion holds static wide.
- **Command & The Glass (`G`):** Command roof/facade intact at z1–z3; Building Sheet opens at any zoom; holding `G` (enabled in Settings) reveals names/labels inside 220 px lens only.
- **Open fronts & midnight oil:** Forge smiths / Tavern patrons stand behind arch pillars and in front of rear wall; yard walkers pass in front. `midnight-oil` panes hold across selection; dim keeper lights glass only; routing/working rooms cast street pools.
- **Mine (`cache-ore`) & Forge (`mixed-tools`):** Mine states exact 60 s token counts (no percentages); Forge billets scale with `N edit calls · last 60s`, result shelf stamps `exit 0` vs cracked non-zero (none without exit data).
- **Shared-file knot:** Two writers show thread + double-pencil knot + panel tiles; 100 agents draw no pairwise lines.
- **Empty village (`no-agents`):** `READY_EMPTY` banks Forge ember (static night glow `VQ-8`), banks Tavern hearth until an arrived patron lights it, and slumbers Portal (night eye ember only; awake Portal night emission scales down 30 %); degraded fixtures stay degraded.
- **Rest seats (`7.1`), petitioners (`7.2`, `AG-7`, `CM-1`), Tavern crowd (`AG-1/2/4`, `G7-2`), door discipline (`W4.2`), wait-age ladder (`W5.4–W5.6`):**
  - Idle agents sit within 15 s (1.4–2.2 s `sit` cycle, static under reduced motion/stale); working bodies never sit; Tavern benches/tables/bar stools + 7–15 s tankard sip; Command stone seats appear only under sitters.
  - `many-waiting`: petitioners line Command's west forecourt in NEEDS YOU order (`wait` hold+beckon + floor candles stepped 12/9/6/3 texels at 1/5/15 min), never on bridges or central bridge north landing; 13+ overflow joins the single group plate.
  - `tavern-crowd` z2: 14 waiting leads fill 8 seats + bar/yard (`TAVERN │ ⊔14 · 47m` accent-filled cell); ≥ 5 min sets tankard down, ≥ 15 min slumps; empty boards step back to dim ink (`G7-2`).
  - `dense-24`/`dense-100` (1624×789 DPR 1.5): overflow forms single approach files trailing from entrances, never blobs/roofs/roads; advances within ~5 s when a worker leaves.
  - `W5.4–W5.6` (1280×800, 2540×1400): 5–15 min ringed medallion, ≥ 15 min 3× motif, notched status cells, static; `COMMAND │ N │ ⟡M` matches top-bar total; top-bar oldest wait fits 1280; off-frame walnut tallies never cover T1 plates.
- **Atmosphere & chrome diagnostics:** Dusk/night cores-first; full vs new moon differs by 1 course; wet reflections contract post-rain. `Shift+D` shows backend, `display:`, `pacing:`, `shed`, optional pass timings (`setPassSamplingEnabled(true)`), pinned/evictable textures, and 192 MB agent-sheet row. Witness clock shows `FIXED`/`SIM`; Sidebar exception shelf hides at zero.

## Renderers, Ladder And Display (10.1–10.3, 0.1, Lane B)

- **Surface Relief:** On WebGPU Frontier, toggle Off / Subtle / Rich (depth order and outlines stay stable); WebGL2 Frontier changes ground lighting only; Canvas disables control with explanation.
- **Swarm parity:** `node scripts/smoke/world-fps-benchmark.mjs --mode=live-parity` on hardware WebGPU (100/150 agents at 00:49; confirm backend stays WebGPU).
- **Backend & parity (`10.1`):** Hardware Chrome defaults to `webgpu` (live switch from WebGL2 after cold compile with zero black frame); `&renderer=webgl`/`canvas` override; Safari/Firefox default `webgl`; software rasterizer → `canvas`. `npm run smoke:webgpu-parity` exits 0 (≥ 99.9 % pixels ≤ 1 LSB; device-loss hands over to WebGL2). In-frame WebGPU failure falls back cleanly to WebGL2/Canvas (`webgpu failed in frame: ...`).
- **Ladder & lights (`0.1`, `2.4`):** Idle `dense-24-agents` reaches FULL (`level 0`) ~2 s after latch (`pacing:` shows latched 60 Hz, 30-interval window misses, veto budget); healthy-timer misses report `missing:timer-under-budget` without shedding; Dashboard return resumes last level (`npm run world:gpu-burst` for receipts). `midnight-oil` 23:10 ships pools at every level (`128 / 64 / 24` admission, attention first).
- **HDR (`10.2`), P3 (`10.3`) & Lane B:** HDR (WebGPU + HDR screen + Subtle/Full) lifts lit windows/fires above SDR while NEEDS YOU stays brightest; SDR/WebGL/Canvas match Off byte-for-byte. P3 screen widens role chroma only (`node scripts/world/generate-p3-variants.mjs --check`). Lane B (`dense-100-agents`): `Shift+D` confirms batched draws, `atlasPages`, agent sheets under cap, and identical dot-run council rings.

## Boot, Reveal And Frames (0.3)

- Boot (`5120×1440`): pre-renderer local-clock sky/sea bands → 360 ms fade over 4 measured bands onto opening pose (never black/pre-opening; no fade in reduced motion).
- Resize (open/close Activity Panel at 1920/2560/5120): zero black frame, screen centre held.
- World → Dashboard → World: 8 held bands → 220 ms fade return, never black.

## Villagers (0.4, 0.5, 0.6, 4.7, 7.3, 7.4)

- **Crowd LOD:** `dense-100-agents` z1 noon: half-scale bodies keep robe colours, crowns, trim, and contact shadows (no black crust/double outline).
- **Feet & walks (`0.4`, `4.7`, `V7`):** Feet stay locked to 1 anchor per facing; 1 walk frame per 4.5 px (every walk frame updates on GPU via walk strips); `WORKING > WAITING > IDLE` speeds; 55 ms/45° turns (≥ 135° pivots in place); reduced motion snaps.
- **Run gait (46/46):** `node --test scripts/tests/run-gait.test.mjs scripts/tests/astra-weapon-pose.test.mjs`; 6 frames × 8 directions after 54 px top-rung travel with planted feet and measured Codex grips; hold resets entry; off in reduced motion.
- **Work facing (`0.5`), strips (`7.3`), crowd (`7.4`) & particles (`0.6`):** Rest faces E/W/SE/SW (only `AG-6` errored faces `DIR_N`). Whole-call `strike`/`tinker`/`gaze`/`read` burst/pause cycles, `wait` beckons, `celebrate` preemption, feet within ±2 px. Loose road files (24 px gap), zero distance-0 stacks, 2-lane gate entry, clear of fixtures. Depth-sorted scuffs & Forge sparks on WebGPU/WebGL.

## Colour Script And Light (0.8, 1.1–1.3, 2.1–2.9)

- **Colour script (`1.1`, `LA-2`, `LA-3`, `LA-5`, `V6`):** Pin authored day (`dayShift: { sunriseShift: 0, sunsetShift: 0 }`) at `06:00`, `12:30`, `18:00`, `19:45`, `22:00` (moonlit indigo, γ 1.10, silver-blue highlights, water cap `0.52` clear night / `0.44` day / `0.37` storm, night rain desat 45 %), `02:00` (exposure `0.51`, floor `0.42`). Verify `noon > golden > blue > night > deep`, violet-blue golden-hour sea (`LA-3`), pearl dry overcast (`LA-5`), no vignette contour rings.
- **Value ladder (`1.2`, `2.5`) & emitters (`1.3`):** No pool outshines source or NEEDS YOU; warm amber outer pool rings (never khaki/grey); attention lights own agent + ground only. Yellow glass, Forge fire, `prop.lantern`, braziers, Forge/Mine sidecars glow crisply at night (daytime unlit).
- **Pharos (`0.8`, `2.7`):** Noon: dark slate glass, no flash/hearth/reflection. Night: `Fl 6 s` (`lighthouse-watch`: `Fl(2)`) with horizontal flare + matching water column, no beam/shaft/sea cone; cottage door casts steady radius-64 hearth pool (empty window dark); reduced motion steady.
- **2.5D light (`2.1–2.3`), fire (`2.6`), apertures (`2.4`), bridges (`BR-6`, `BR-7`), casts (`2.8`) & water columns (`2.9`):** Windows light walls/streets, never roofs; filled ellipses; bodies keep costume hues & ink protection + 1-texel backlit opaque rim; standing props keep colour. Fires step 3 levels every 140 ms (windows/attention never flicker). Worked (`1.0`) and routing (`0.6`) rooms lay street pools; keeper (`0.40`) and hall panes lay none. South bridge candles (`BR-6`) and Miner's trestle lanterns (`BR-7`, timber deck, 2-file pass behind near rail) catch in 1 step with round. Lamp casts stay inside pools. Water columns & broken water casts land on uncovered water only (Canvas parity).
- **Night looks (`NL-1`–`NL-4`):** `NL-1` flat-course jambs on Forge/Tavern/Taskboard/Watchtower (Command/Portal/Archive unchanged); `NL-2` warm frame rim; `NL-3` standing lamp silhouettes inside street-lamp pools (trails at MINIMAL); `NL-4` carried lanterns for villagers abroad (not Command queue or indoor Tavern stools; ≤ 24/12/0 pools, dimmer than NEEDS YOU/candle).

## Sea And Ships (3.1–3.12)

- **Water cycle (`3.1`), sun/moon path (`3.2`, `LA-1`, `LA-1b`, `LA-4a/4b`), outer sea (`3.3`, `3.4`):** Exact palette steps, river current, static reduced-motion dashes. Gold fading sun road (`LA-1`, hidden in fog `LA-1b`); broad pale noon sparkle; clear silver moon column (`LA-4a/4b`, strip p95 ≥ L* 55 at 22:00). Survey (`5120×1440` z1): stepped depth stops, swell dashes, cloud courses, cat's paws, zero tile repeats.
- **Shoreline (`3.5`, `3.6`, `BI-1`, `BI-3`, `QW-4`):** Boulder revetment; 12-step swash peeling north (`BI-3`, lagoon half-reach `QW-4`); night foam dims 22 % (`0.22`) and unlit dry sand `0.84` (lit sand unchanged); breezy lake cat's paws vs glassy fog (`BI-1`).
- **Reflections (`3.7`, `3.11`, `EN-4`, `EN-7`), rain rings (`3.9`), shallows (`3.10`), ships (`3.8`) & Canvas (`3.12`):** Clustered ribbon mirrors, 14 Harbor piling feet/collars, ≤ 12 FULL body reflections (no labels), clean WebGPU planar mirror; liquid rain breaks mirrors & lit accents together on all tiers (`EN-7`), snow breaks none (`EN-4`). Liquid rain draws rings on water only (none in snow `EN-4`); clear noon z2 shows specks + caustics. Ships draw at 1× (5 baked roll frames, whole-texel bob, V-wake, masthead flags). Canvas matches within palette tolerance.

## Land, Seasons And Ground (0.7, 5.1–5.8)

- **Coast/ground:** Curved NW/NE sand coves (snow-covered in winter), clean SW/SE corners, calm lawns, lighter roads/plazas, 1–2 px cloud seams.
- **Trees (`0.7`), seasons (`5.1`, `5.3`, `5.4`), Turning Year (`BI-2`, `BI-4`), woodland (`5.5`) & calendar (`W6.10`):** Downwind whole-texel lean (upright in fog). Jan/Apr/Jul/Oct shifts + Autumn/Winter building overlays aligned with roofs and clear of openings. Check `2026-09-10`, `10-15`, `11-03`, `11-25`, `12-15`, `2027-04-10` on wildwood (`8,33`) + river-floating autumn leaves (`9,25`). Tall woodland stands; pines snow only after snowfall. Calendar dates: Dec 21, Jun 21 (night bonfire fixture light), Oct 15, Saturday — all static, never displacing Chronicle dressings.

## Buildings At Work (6.1–6.7)

- **Craft, parts (`6.1`), cycles, doors (`6.2`), rooms (`6.3`), smoke (`6.4`), pennants (`6.5`), Terrace (`MB-5`) & dressing (`6.7`):**
  - Winter snow on Windmill (1 sail fan), Terrace pillars/apron, Rustic Trestle (Command metal bare); 1 px dark outline on Forge/Archive/Terrace/landmark bridges; dark daytime Pharos glass.
  - Work parts (`sheave` 6 fps, `crane` 4 fps, `bellows` 4 fps, Taskboard lanterns) and work cycles (Forge 8 Hz, Portal 6 Hz) run only for working visitors; Command braziers (6 Hz) and Pharos lens (4 Hz) follow `lamps`; empty = `base.png`.
  - Doors play 110 ms open/close (`closed → ajar → open`); night rooms step `0.40` keeper (glass only) / `0.60` routing / `1.0` arrived; chimneys smoke ≥ 3 puffs leaning with wind; 4 fps pixel pennants fly downwind; active spend pillar trickles 2 fps for 10 min & opens 4-provider Quota Ledger on click; Chronicle dressings reflect verified lifetime ledger only.
  - `npm run world:validate-buildings` passes ([`building-style-contract.md`](building-style-contract.md)).

## Moments (8.1–8.3)

- **Staging (`8.1`):** Medium/Major peaks sit inside safe area off chrome/plaques/front buildings, else dock as edge plate (`ARRIVED`, `DEPARTED`, `DISPATCH`, `RETURNED`, `RELEASE`, `PUSH FAILED`) with residue thread (`recentMomentPeaks()`).
- **Departure (`EF-2`):** Gate arch walk-out → 3-step rising violet column → cream rim → 3-step sink + dust → 12 s stepped-glow sigil (reduced motion: unlit sigil only; hidden tab skips).
- **Audio sync (`8.3`):** Peaks land on cue notes (`recentCuePeaks()`, hold ≤ 1.5 s); silence/reduced motion run ungated.

## Camera (4.1–4.8)

- **Shot scales (`4.1`, `MB-1`):** Confirm viewport table (`1440×900`, `1920×1080`, `2560×1440`, `5120×1440`, `1512×982@2`, `1080p/1440p@1.5`) and Ambient wide stepping out to survey when wide = medium ([`character-mode/docs/camera.md`](../claudeville/src/presentation/character-mode/docs/camera.md)).
- **Land-weighted (`4.2`, `W5.1`) & Calm Auto (`W5.2`):** Sea ≤ `landWeightSeaCap`, cohort inside 12 % margin, crowns whole; Auto holds z2 medium at 1080p/1440×900, moves < 15 % of 3.5 s intervals over 10 min at 2540×1400 z1, no tier-1 breath, manual sea pan untouched.
- **Attention hold (`4.3`), survey (`4.5`), flight (`4.6`) & rungs (`4.8`):** `A` includes walking/pending destinations (32 px pad, zero recoil, 10 s hold, 1-frame abort on wheel/drag). Survey places horizon at 10–14 % (no other auto shot shows horizon). 3→1 glide uses smooth single dolly + fat pixels on GPU (stepped on Canvas), settles back on abort (`fatPixelsFrame: false`). DPR 2 (`0.5..3`) and DPR 1.5 (`0.6667..4`) render exact integer backing px.

## Chrome And Dashboard (0.9, 9.1–9.11)

- **Dock (`9.1`), call card (`9.2`), busts (`9.3`), tooltip (`9.4`), hover plate (`XP-4`), frame kit (`9.5`), stepped panels (`9.6`):** 1280×800 top bar row-1 clean; dock never covers T1; call card shows observed ask/age/provenance only; 32 px crisp busts; 400 ms `#cvTip` (no native `title`); 250 ms ≤ 2-line walnut hover plate (including touch long-press); 9-slice `assets/ui/` PNGs at 1×/2×; 3-step 120 ms `--cv-step-in` panels.
- **Dashboard (`0.9`, `9.7–9.11`):** 1100 px columns at 2560/5120, urgency top-left; translate-only FLIP to bell lane; ≥ 5 min filled plate, first card `ANSWER FIRST`; `TRANSCRIPT` strip labels; 5-min (`80×16`) → 10-min (`160×16`) tape growth; `A` through filters shows `Selected outside filters`.

## Terrain Cache Scalability

- Run `npm run world:validate-terrain` and `npm run world:validate-buildings`.
- Confirm `window.__claudeVillePerf.canvasBudget().terrainCache` uses `single-surface` at `MAP_SIZE = 40` (6,560,000 px inside 7,000,000 px reserve); re-verify before raising `MAP_SIZE`.

## Sprite Refresh Audit

- Run `npm run sprites:audit-refresh` before regenerating/replacing sprite assets; require clean manifest audit/validation and record visual-diff evidence before merge.

## Regression Notes

- Check browser console after every scene; keep desktop QA ≥ 1280 px wide (test `/m/` and `/strip/` separately when touching those profiles); log scene ID, viewport, backend, and failure details.
