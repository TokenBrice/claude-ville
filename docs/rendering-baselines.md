# Rendering Baselines

ClaudeVille's renderer baselines are deterministic review evidence, not universal browser benchmarks. Every report records the exact Chromium build, viewport, DPR, adapter/backend metadata, OS, CPU, and capture fence telemetry.

Visual captures boot an isolated ephemeral-port server by default (never touching port 4000). All captures use `?sim=1` fixtures and never read or mutate provider session data.

## Capture manifest

[`scripts/world/render-baseline-manifest.json`](../scripts/world/render-baseline-manifest.json) documents the review scenario matrix across viewports, atmospheres, and populations (validated by `scripts/tests/render-baseline-manifest.test.mjs`). Each entry declares:

- scenario and deterministic timeline cut;
- atmosphere, weather seed, and reduced-motion state;
- viewport, DPR, browser zoom, and camera pose source;
- expected agent population and focal subject;
- whether the frame is a north-star still or needs an overlay census.

The matrix covers the practical 1440x900 second-screen composition, 1920x1080 reference desktop, and 2560x1440 large desktop. It includes normal, dense-24, dense-100, empty, one-agent, needs-user, errored, selected-behind-building, building replay, and reduced-motion storm states. Clear noon, dusk, torchlit night, rain, and storm are represented.

Frozen-frame visual QA captures run through [`scripts/visual/capture.mjs`](../scripts/visual/capture.mjs) and compare through [`scripts/visual/compare.mjs`](../scripts/visual/compare.mjs):

- `--backend=webgpu`: default six WebGPU reference cases (noon/night controls plus four Frontier poses);
- `--backend=webgl`: GPU-resident WebGL2 captures;
- `--backend=canvas` (or `--backend=canvas --postfx=0`): hybrid PostFX or pure Canvas fallback captures.

## Commands

Capture the default six WebGPU reference cases to a temporary candidate directory and run the visual comparator:

```bash
run_dir=$(mktemp -d)
npm run visual:capture -- --out="$run_dir"
npm run visual:gate -- --candidate-dir "$run_dir"
```

Capture a single ad-hoc case on any backend (for example WebGL2 or pure Canvas):

```bash
npm run visual:capture -- \
  --case=mixed-tools:12:clear:2 \
  --sizes=1920x1080 \
  --backend=webgl \
  --out=output/visual-capture/dev
```

Candidate directories under `output/visual-capture/` store `composite.png`, `attribution.bin.gz`, full `meta.json`, plus local debug passes (`scene.png`, `emission.png`). Tracked golden directories under `claudeville/visual/golden/` store only `composite.png`, `attribution.bin.gz`, and compact projected `meta.json` (updated only when `--accept` is explicitly passed).

For a clustered WebGPU workload, run `node scripts/smoke/world-fps-benchmark.mjs --mode=live-parity`. Defaults are 100 and 150 working agents, clear weather at 00:49, Frontier on, 2560×1440 at DPR 1, collapsed Sidebar and automatic camera starting at zoom 2. Use `--counts=50,100,150` to include the smaller cohort. Each default run warms up for 4 s and samples for 8 s. Compare successful paints separately from animation callbacks, then check paint intervals, the 60 Hz budget hit share and WebGPU telemetry.

## Recorded diagnostics

Each capture records:

- requestAnimationFrame p50/p95/max;
- profiled update, render, and total p50/p95 plus render-stage segments;
- full-frame Canvas upload, water-mask upload, setup CPU, shader CPU, and GPU timings;
- adaptive PostFX level, score, driver, last degradation reason, and source-frame override;
- named GPU textures/attachments and total bytes;
- resident-GPU quality level and reason, the C3 effect-budget shed list with named modes and the shed reason, per-pass GPU/CPU timings for `upload`, `scene`, `bloom`, `present` (opt-in per-pass sampling via WebGL2 `EXT_disjoint_timer_query_webgl2` or WebGPU `timestamp-query`, one pass per 12 frames in rotation, disjoint samples discarded), and pinned versus evictable texture bytes with the live body-atlas size;
- visible and cached Canvas pixels, terrain strategy (`single-surface` at map size 40), and frame failures;
- trail policy, cache space, repaint totals, high-water pixels, and per-camera-mode timing;
- a versioned approximate overlay census for requested normal/dense frames.

The census is deliberately descriptive. It freezes the current vocabulary until the scene-salience governor exposes authoritative admission counts.

## Atlas and WebGPU upload counters

**Current residency policy.** `GpuWorldRendererShared.js` budgets 256 MiB for unconstrained desktop WebGPU and 160 MiB for mobile, constrained adapters and WebGL2. Cached sources share that budget with other allocations and have a separate 768-key limit. Check pinned bytes, evictions and re-uploads over the same camera path. See the [material contract](material-channel-contract.md#v9-gpu-record-layout-samplers-typed-uploads-and-channels) for the reserve and pressure rules.

The current `world-pilot` atlas has four 2048×1056 RGBA8 pages (8.25 MiB per page).

**Layout study · November 19, 2026.** The 24-agent fixture with 140 px cells, four pose cells per agent and 17 six-frame walk strips needs 198 cells. Ten columns need 20 rows. Allocating rows in groups of three gives a 1400 × 2940 page that also fits the 25th agent. The previous 1400 × 3780 layout used 26.92 MiB more across three CPU canvases and three GPU textures. Cropping the four pilot pages from 2048² to 2026 × 1801 in that study saved another 16.65 MiB across decoded images and GPU textures. These figures count RGBA8 backing stores.

In a sweep from 2 to 30 equipped walkers, exact-height pages resized on 22 of 28 arrivals. Two-row groups resized 15 times for 2.00 MiB of mean extra backing. Three-row groups resized 12 times for 4.19 MiB mean and 9.87 MiB peak extra backing across all six copies. Four-row groups resized 14 times and cost 4.25 MiB on average. These counts exclude the initial allocation and include width changes.

WebGPU's `atlasRecords` and `individualRecords` count producer labels before batching. Read `sceneTextureBindings` for the scene draws that actually bound a group and the records that sampled the runtime albedo page, pilot, agent atlas, cue atlas or another texture. The runtime page accepts small albedo-only sources. Records with sidecars, oversize sources, screen-space geometry or explicit exclusions keep their own bindings. Blend, depth and painter order can split draws that use the same page.

Take differences of `uploadBytesByKind` across a settled window to distinguish whole images, image patches, runtime albedo-page fills, typed fields and light records. Their sum is `uploadBytes`. One image revision can issue many patch copies. Per-draw record and uniform buffer writes, particles, rain and marks are additional traffic. `uploadMs` measures CPU elapsed time issuing the counted uploads, smoothed across frames.

**Historical atlas measurements · November 19, 2026.** The following hardware and software captures predate the v0.78.0 desktop budget.

In the RTX 5070 Ti night capture at 2268 × 1350 backing and host load 17–27, 175 of 426 records used the runtime albedo page and the scene built 183 batches. Across 1,465 frames the renderer counted 831,438,070 bytes, including startup (567.5 kB or 554.2 KiB per frame). Its 177,888,500 pinned source bytes exceeded the 167,477,116-byte cache ceiling. Substituting the two compact atlas sizes in that same snapshot yields 155,048,852 source bytes and 11.85 MiB of headroom. Check actual eviction and re-upload counts on the same camera path before adjusting the ceiling.

A same-process SwiftShader replay of the 24-agent night scene at 1040 × 720 backing recorded the following short windows before row grouping. Both final frames contained 284 records and 116 scene binds. The compact frame had 102 runtime-page, 31 pilot, 24 agent-atlas, 57 cue-atlas and 70 other records.

| | Before | Compact |
| --- | ---: | ---: |
| Submitted frames in window | 7 | 5 |
| Counted uploads / bytes in window | 69 / 25,714,688 | 51 / 10,473,884 |
| Agent albedo and channel bytes per frame | 3,379,109 | 1,675,405 |
| Resident texture bytes / lifetime evictions | 175,768,276 / 4 | 157,165,812 / 0 |
| Final CPU `uploadMs` / one-minute host load | 620 ms / 38.1–38.5 | 1,448 ms / 46.0–46.5 |

The queue trace also recorded ground semantics, building glass, runtime page fills, light tiles and light records. Different loads and animation samples limit timing comparisons. A renderer with the compact pilot saves a further 14,595,304-byte copy whenever the occluder gate reopens with the same resident pilot revision.

On one frozen 296-record night frame, the old and compact atlas layouts produced identical scene, emission and composite hashes within each software backend. An eight-frame fixture also matched albedo, material and emissive texels across walk, prop, roster and LOD changes, including after WebGL2 context restoration and WebGPU device replacement.

## Canvas and WebGL2 effect parity

The ground-truth signals below must be present in both renderer modes. WebGL2 keeps them inside existing scene records, overlay-safe categories, or the scene/composite shaders; it does not add a pass.

| Effect | Canvas path | WebGL2 path |
| --- | --- | --- |
| Time-of-day and weather grade | `CanvasGrade` composite fills over the finished frame from the same C2 `lightGrade` | `GRADE_GLSL` on each albedo fragment before the light loop |
| Local light pools | Stepped colour-dodge stamps on 2:1 ground ellipses, accumulated into one pool layer per frame (the hybrid PostFx path runs the same 2:1 `applyPools`) | Multiplicative stepped pools per light after the grade, as 2:1 ground ellipses whose overlapping courses take the brightest; authored emission added after both |
| Attention lights (waiting, errored, rate-limited) | The same stepped pool courses at small radii (34–40 world px, intensity ≤ 0.6), brightest-wins | The same courses; they never take a wet-reflection slot (`u_wetMask`) |
| Building, tree, and villager casts | `RakingLight` stamps blitted per building, per tree (`drawTreeCasts`), and in villager contact stamps | The same stamps as `ground:building:<id>`, `ground:tree:<x>,<y>`, and villager ground records; uploaded only when the sun bucket changes |
| Sun's lift (SD-3, look `sd3`) | Whole steps only (`canvasSunLiftSteps`, `drawSunLift`): on the bare terrain, a luminosity lift cut to the shade field's lit cells on confirmed land, held under the ceiling per texel | `sunLift` in both scene shaders after the SD-2 step: lit terrain by the ground rule and lit receivers by their verdict, a stepped gain under a luma ceiling, never bodies or water |
| Coherent ground haze | Quarter-resolution haze field | One additive `ground:haze` record using the same cached field and live strength |
| Fog banks (fog weather) | `WeatherRenderer.groundFogLayer` world-locked stepped banks on the ground plane (`drawGroundFog`), under every body, building and tree | The same layer as `ground:fog` records each frame, plus the scene fragment's screen-Y fog mixing. With look `ms1` above 0 (the default) at FULL and REDUCED, the MS-1 low mist replaces both (`GpuFrameState.resolveMist`); Canvas has no low mist |
| Cloud shadows | `CloudShadowCourses`: three dithered world-locked courses from the shared noise tile, as a cached multiply pattern | Three courses from the same 256² tile (`u_cloudTile`), scaled by cloud cover, shaded per record on each record's own texel grid (`ATMOSPHERE_COURSES_GLSL`: a sprite's origin fraction, the world grid for ground records and particles) so a body between world texels keeps whole k×k blocks |
| Aerial perspective | `BackdropGrade.drawCanvasAerialHaze`: the stepped screen-Y haze before the frame grade, in the haze colour's preimage | Screen-Y haze shaded per record with the cloud courses (same grid rule; the screen row is read at the texel centre); `BackdropGrade.drawResidentBackdropGrade` lays the same haze and vignette courses over the 2D backdrop |
| Outer ocean and horizon | `CoastBake.drawOuterOcean` on the 2D backdrop in the grade's preimage: horizon band four tiles above the north vertex, sun/moon glitter column, deep fill to every view edge | The same backdrop draw in final graded colours under the GPU canvas |
| Coast, water ramp, and night/storm water | The baked coast in the terrain cache plus a mood-recoloured copy of the baked water at night or in storm (`drawCanvasWaterMood`) | The same baked terrain, with water mood applied to water-material fragments (`u_waterMood`); the water material sidecar is painted from the baked coast cells |
| Water state and night reflection | `CanvasWaterState.js` lands the resident water grammar on Canvas (glints, current bands, river streaks, night reflections, swash, rain rings, and building-light columns as flat stepped courses); PostFx water displacement and grain move in whole art pixels | Palette-cycled depth stops (3.1: shoreward swell and river current from the baked cycle-offset field, deep-sea swell sets beyond; a lit texel takes the next shallower stop), the seaPath sun/moon path (3.2), lapping swash and a drying wet band (3.6), rain rings (3.9), seabed specks and a clear-day caustic net (3.10), plus the existing local-light reflection branch; reduced motion holds today's static dash frame, a static path speck set and a fixed ring set |
| Surface wetness | Material darkening plus discrete damp marks | Material weather response on authored material pixels, including terrain and water |
| Fish, waterfowl, gulls, land birds, landmark activity, and harbor traffic | Overlay-safe category in the Canvas depth stream | Skipped in the depth pass and replayed once above the GPU island |
| Fireflies and ash-islet motes (zoom ≥ 0.9) | Shared `WildlifeRenderer` upper-overlay draw after the grade: Apr–Oct fireflies (caps 12 below z3, 16 from z3), twelve year-round night ash motes (eight round roots, four at trunk/canopy height), two glow courses; stepped MotionClock poses and budget/pressure gates | Identical shared upper-overlay draw (also WebGPU); both populations report live/cap/gate in ambient diagnostics |
| Mine rock-crystal night glow | `EmitterCuts.drawMineCrystalGlow`: authored cyan/mint crystal cores restored at 0.65 alpha, with faint 2-/4-texel cyan halo courses (checker-dithered outer rim) on the same carved upper overlay, `lamps` clock gate; no quota/cargo/assay recolour | Identical cached core/halo cuts and silhouette carving on the upper overlay (also WebGPU) |
| Open-air particles (chimney smoke, torch and forge embers, seasonal drift) | In the Canvas frame, graded with it | Live particles draw in the GPU scene pass as depth-tested instanced quads; lit presets take the frame grade (C2). The reduced-motion static chimney wisp replays on the upper overlay |

The following decorations are intentionally Canvas-only and must not be mistaken for a missing state signal during paired review:

- discrete ground and roof damp-mark stamps; WebGL2 carries material wetness instead;
- the hovered building's ground-footprint decoration.

The fog banks and live world particles (footfall motes, agent rain-splash, token motes included) are cross-backend ground truth now, not Canvas-only: the fog banks run in both GPU scene shaders (at MINIMAL or with look `ms1` at 0; otherwise the GPU paths lay the MS-1 low mist), the Pharos light characteristic draws on the shared ungraded overlay with its flashing warm column in the shared light list, and every live particle draws in the GPU scene pass as a depth-tested instanced quad (only the reduced-motion static chimney wisp stays on the upper overlay).

Paired review has a unit-test half (QA-6): a new visual system that adds a shader term ships a parity twin in the style of the `sea-*` identifier twins (`scripts/tests/sea-weather.test.mjs`, `sea-sky.test.mjs`) — the same expression or constant asserted present in the WebGL2 GLSL and its WGSL twin — so a WGSL-only or GLSL-only drift fails `npm run test:unit` instead of waiting for a browser. The measured gate stays `npm run smoke:webgpu-parity`: on a host without a WebGPU adapter it reports n/a (exit 2) rather than failing, so it and a `smoke:v3-truth` subset are pinned as manual release checks in `.claude/skills/release/SKILL.md`, not CI jobs.

## Trail camera benchmark

Persisted movement history remains available to diagnostics and replay, but routine history is not painted over the live village. Only a short recent route for the selected or action-needed agent draws directly; camera motion never allocates or repaints an ambient trail cache.

Profile the four camera modes against the same dense-100 history:

```bash
npm run world:benchmark-trails -- --duration-ms=2200
```

The benchmark fails when any camera mode allocates or repaints an ambient historical cache. It reports frame p50/p95, semantic trail draw time, cache pixels, render-stage timings, and PostFX diagnostics for stationary, manual-pan, follow, and director-glide modes.

## Golden hour sweep (T5)

The capture manifest above is review evidence; the hour sweep is a gate. It pins brightness, so a lighting retune that drifts a backend, or drifts one backend away from the others, fails with numbers instead of waiting for someone to notice a darker evening.

```bash
npm run world:golden-hours                                # check WebGPU, WebGL2 and Canvas
npm run world:golden-hours -- --renderers=webgpu --scenes=clear-2300
npm run world:golden-hours -- --update                    # recalibrate after an intended change
npm run world:golden-hours -- --frames=output/golden-hours  # also write the frames for review
```

It runs on an isolated server with the real-GPU launch (`scripts/smoke/support/chromium.mjs`), takes about 90 seconds and is opt-in: it needs a hardware WebGPU adapter, so it is not part of `test:unit`, `validate:quick` or CI. Exit 0 passes, 1 fails and 2 means nothing failed but a backend did not start.

- **Scenes** (`scripts/world/golden-hours-metrics.mjs`): clear 05:00, clear 12:00, clear 19:15, storm 19:15, clear 23:00 and storm 02:00 on 2026-10-24 (season and moon phase fixed), with seeded weather profiles. Since LA-2 the village keeps the real sun, so each scene is pinned by grade key, and the id is its hour on the authored day. The six pins are pre-dawn + 30 min, noon − 30, blue hour − 30 (twice), night + 60 and deep night. The page runs on Europe/Belgrade, so that date's real sun sets the keys; the resolved hours are in the curve's `sceneHours`.
- **Determinism:** the `no-agents` sim scenario (no live data), reduced motion from the first frame (the motion clock stays at 0, so the swell, cloud drift and lightning hold still), `AtmosphereState.update` pinned to the date in fixed mode with each scene's hour forced from its key, the camera pinned at tile 18,20 zoom 1 on a 1920×1080 page, the quality ladder held FULL and the mark governor calm. A scene is captured until two captures 1.2 s apart agree. Repeat runs on one machine agree within 0.01 luma.
- **Readback:** WebGPU through the renderer's own `debugCaptureTargets()` composite (headless screenshots miss its swap chain); WebGL2 and Canvas (the hybrid Canvas world with its WebGL PostFx) through a screenshot of the world stack with every DOM layer and the label overlay hidden.
- **Metrics** over the island region (the middle 60 % × 70 % of the world stack): mean luma, P10 and P90 (8-bit Rec. 709 on the encoded values), the dark share (luma under 32) and the warm share (bright pixels with red over blue by 48 and green between). At night the warm share is lamp light: pools, lit windows and the Pharos lens. By day it also counts sunlit timber and sand, so it is compared per scene, never across hours.
- **Checks:** every scene stays within the committed curve (`scripts/world/golden-hours.json`: mean ±2, P10/P90 ±4, dark share ±0.03, warm share ±25 % or ±0.002); declared orderings hold on every backend (noon is brighter than dusk, night and dawn; a storm is darker than clear at the same hour); WebGPU and WebGL2 means stay within 2 of each other, and Canvas within 12 of the GPU path. Canvas reads about +10 at storm 19:15 and +7 at clear 19:15 (it grades on the CPU), within about 4 elsewhere.

The curve holds numbers only; no PNG is committed. Recalibrate it after the sea, sky or grade changes you intended (`--update` rewrites the measured values and keeps the tolerances), and review the JSON diff in the same commit. A half-strength `MOONLIT_NIGHT_STRENGTH` moves clear 23:00 and storm 02:00 by about 3 luma on every backend and fails the gate. Calibrate on the reference machine and note it in the commit; tolerances are meant to absorb cross-GPU noise, so widen them in the curve file only with evidence from a second machine.

## Review gate

Before material, atlas, or GPU-world work begins:

1. Approve the clear-day, torchlit-night, and action-needed storm north-star stills.
2. Retain WebGL, flattened PostFX, and Canvas records from the same manifest revision.
3. Record the reference hardware and power state; never publish the numbers without them.
4. Confirm the normal and dense overlay census can be compared after salience changes.
5. Confirm every camera mode reports zero ambient trail-cache pixels and repaints.
6. Keep `MAP_SIZE` at 40. `npm run world:validate-terrain` remains the authority for cache strategy and margin before any map expansion.

**Package 0 baseline · August 21, 2026.** The 6,560,000-pixel estimate remains within the 7,000,000-pixel reserve, leaving 440,000 pixels (about 6.3%). `TerrainSceneBuild.js` reports `single-surface`. The validator also prints a prospective 3×3 layout of 16-tile chunks for expansion planning. Re-record the figures when terrain geometry or the planner changes.
