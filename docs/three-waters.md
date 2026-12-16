# Three Waters

Three Waters shipped in v0.77.1 on December 12, 2026. This document preserves the art brief and dated verification record.

The v0.77.1.1 hotfix moved the farm uphill and cleared the windmill stairs. v0.77.1.2 widened the grazing loops, added a second hen and adjusted the ducks, lily pads, Forge dog and Archive cat. The Hundred-Strong (v0.78.0, December 15) followed with swarm rendering, crowd simulation and WebGPU residency changes. The top bar now reads `v0.78`.

The goal is a village that explains the state of the agents in three seconds and holds the eye for three minutes. The test of this redesign is whether someone could recognize ClaudeVille from a crop of a single bridge.

## Starting point

Keep v0.77.0, The Lamplighters, as the reproducible baseline. The art studies show a pale limestone town with slate roofs above deep jade water, sunlit steps, cool recesses and a blue-hour court illuminated through the Command doors. They are concept paintings. Their camera, crowd size and perspective take liberties. The running village must keep its isometric 2:1 projection, real agents, stable routes, truthful signals, camera controls and live session data. Preserve all nine semantic landmarks. Never add dummy residents to dress a scene.

## The island in section

- Raise the Archive on a limestone bluff with shaded reading bays, cypress or umbrella pines and a spring emerging from a cistern. Water drops over stepped lips into the canal.
- Make Command the middle level. Let a fan of worn steps open onto a public court. A stone arch carries walkers across the water. Warm reflected light picks out the underside of the arch. Keep the center quiet for silhouettes and urgent marks.
- Let the Forge and Harbor occupy the low quarter. Cut tidal arches and timber galleries into the waterfront. The river gathers into the shipping channel. Shape the Portal coast as old masonry and broken cliffs, with a distant island silhouette.
- Test 48–96 art pixels of overall relief where routes and framing permit. Current base elevations are 8 pixels at Command and 16 at the Archive. Give changes of level real approaches, stair landings and railings. Judge elevations by what they reveal at ordinary zoom.

## Milestones

### 1. The Masterwork

Deliver one playable district spanning the Archive, Command and their bridge. Start with the land section, water route and large shapes. Build masonry in layers, deep recesses, stairs, readable work bays and a stone crossing. Tie light and wet reflections to the shapes. Give the two occupations distinctive working positions. Keep people on the correct surface, their feet grounded and their heads, hands and bells visible. The architecture must remain convincing with the village empty. Establish the art method and performance envelope here before expanding.

### 2. The Sculpted Isle

Carry the height system and continuous watercourse through the rest of the island. Give rocks, walls, natural shore and timber quays distinct treatments. Keep shipping lanes, recovery routes, landmark selection, arrival and exit paths intact. Compose a legible silhouette in the overview.

### 3. The Living Guilds

Rebuild the nine landmarks as layered places with furnished interiors, foreground occlusion and positions to work or rest. Readers use desks and turn pages. Smiths alternate striking and inspecting. Delegates receive a sealed letter. Collaborators share a worktable when their telemetry supports it. Waiting agents present a scroll with their bell. A verified push sends a ship out. Resting villagers lean on a parapet or sit beneath a tree. No invented actions, messages or social links. Preserve distinct identities and introduce authored close-up details where the scale warrants them.

### 4. The Four Seasons

Compose dawn with cool mist and rose stone, midday with clear jade water and deep shadow, golden hour with long directional casts, blue hour with apricot interiors against cobalt, midnight with moonlit silhouettes, and storms with visible shelter. Let weather interact with terrain. Runoff feeds the canal, snow accumulates around shelter, a gust travels through foliage, signs, pennants and smoke. Footsteps disturb wet ground. Wildlife follows plausible routes. Tie ambient motion to the existing clock and reduced-motion setting.

### 5. The Final Illuminations

Refine camera framing at varied populations, sidebar presence, labels and top-bar density. Give World room while preserving immediate incident visibility, precision in Dashboard and the separate mobile profile. Finish performance, accessibility and cross-renderer validation.

## Art and engineering method

Use authored modular architecture and character sprites with procedural terrain, stepped materials, occlusion, water, weather and light. Generate or paint references offline and convert accepted work into pixel-aligned layers with explicit depth, material and emission. Keep the local zero-build runtime, no new runtime dependencies, no full-frame illustration overlays. Prefer shared art and geometry across Canvas, WebGL and WebGPU. Cache static work and reuse existing clocks. Retain quiet-scene frame reuse.

## Acceptance before expansion

1. Compare v0.77 and the new district with matching camera, weather, population and renderer. Inspect day and night at 1× and 2×. Inspect the silhouette at thumbnail size and desaturate to check the light distribution. Check the actual rendered scene before changing any visual references.
2. Exercise empty, 6, 24 and 100-agent cases. Check existing attention cases, wait order, recovery, occlusion, pointer selection, accessible reduced motion, walkability, bridge traffic and crowded approaches.
3. Check terrain and building validators, art budgets, the normal render smoke, frozen visual comparisons and focused tests. Inspect any intentional frame differences. Compare performance under the same conditions and check memory, caching and fallback behavior.
4. Preserve a clear boundary between milestones. Publish further releases only when requested. Record implemented scope, remaining risks and evidence alongside the work.

## Milestone 1 record · December 12, 2026

The preserved starting point is [The Lamplighters, v0.77.0](https://github.com/TokenBrice/claude-ville/releases/tag/v0.77.0), commit `5d15c9ba`. The Masterwork was the first district built for Three Waters.

### Built district

- The Archive has 48 pixels of relief, two parallel flights of stairs, vaulted book bays and sloped lecterns. Command has 24 pixels of relief, three adjacent flights facing the plaza, a dispatch chest and the original east stair. Both sites keep their entrance and work coordinates. The queue and overflow positions are covered by the real surface pathfinder test.
- The spring above the west bank falls from +50 through +33 and +16 to the canal at −1. The shared ripple field includes all three landings. The planar reflection texture stays centered on Harbor. The water test checks the ends and center of each spill and compares the Harbor mask with and without the spring.
- The stone bridge keeps the authored crossing profile, abutments, flame positions and foreground occlusion. The quay lamps use the existing dusk schedule. The masonry follows the world pixel grid and existing palette. Its temporary 830 × 540 RGBA buffer occupies 1.71 MiB, and the completed terrain goes into the existing cache. Furniture uses the depth-sorted prop layer. There is no new rendering pass, world clock or runtime dependency.

### Evidence and limits

The reference set covers noon, night, snow, a 100-agent workload and Harbor at blue hour. Each scene changed visibly against v0.77 and was reviewed before acceptance. The six WebGPU references and separate WebGL and Canvas daylight checks all reported stable frames, no page errors, no label collisions and no hidden critical heads. The hardware test checks the Archive face against both drawing orders and fractional zooms. Movement tests cover 6, 12 and 24 simultaneous visitors. The empty court has a deterministic, palette-locked raster test.

A local paired CPU probe alternated six runs of the flat-coast ground fixture from the terrace tests on the release and the new code. After discarding the first run of each, median main-thread CPU time was 350.49 ms on the release and 357.90 ms including the new masonry on this checkout. The probe excluded GPU upload, presentation, runtime assets and browser compositing. In the 100-agent capture the texture cache rose from 96,945,590 to 97,283,782 bytes against a 167,411,712-byte cap. Local contention makes the wall-clock numbers unsuitable for a frame-rate claim.

Four Frontier hardware checks passed on this checkout. The warm-start fixture now holds the date at summer noon through reload. Previously a clear noon could reload into real winter frost, correctly invalidating the saved terrain. With matching inputs the reload recorded one cache hit, zero bakes and zero writes. Device recovery, Harbor reflection bounds and Archive depth also passed.

This milestone’s local run was inconclusive on timing. The final isolated ground and winter checks measured 16.79 ms and 17.32 ms respectively against a 9 ms maximum per slice with all 16 logical CPUs busy. The same checks also exceeded the cap locally on the release baseline. Before extending this approach across the island, repeat the 9 ms ground-slice checks on a quiet host. Keep the rest of the shoreline, furnished interiors and climate-specific details in their later milestones.

## Milestones 2–5 · December 12, 2026

Three Waters retained the authored landmarks and character sheets. The renderer builds surrounding terrain, facades, furnishings and gestures in code on the same art grid. There are no new runtime dependencies.

### 2. The Sculpted Isle

Windmill Knoll and Lighthouse Headland reach 48 art pixels, with lower landings and bidirectional stair links. The west cliffs reach 64 pixels. Their paved lookout is walkable. The broken aqueduct, quarry ledges and outlying sea arch are scenery. Portal, Mine, Forge and Harbor keep their existing walk heights, entry points and shipping clearances. The Ash islet has a broken rim of slate, projecting roots and flowering ground cover. Two stone pines lean over the north bank.

The Archive spring enters the original river. Broken current strokes, bridge eddies, four rain outlets and the harbor tide share the existing water timing. The natural beaches, protected coves, tidal pools, stepped stone quays and timber landings use distinct surface treatments. Door and dock coordinates still come from the village layout. When changing a surface, verify the walk graph, projected feet, light origins and picks together.

### 3. The Living Guilds

All nine landmarks have exterior details and furnished views at inspection scale. Select Command, Archive, Harbor, Watchtower or Mine at 2× or closer, or dwell with the Glass, to see a room open. Tavern, Forge, Portal and Taskboard already expose their working faces. Their fittings appear at inspection zoom without a second roof transition. Projected furniture remains in the depth pass. Wall-mounted pieces on WebGPU share the owning landmark's depth page. The assay room masks the exterior crystal glow. A small folio turns on a bracket beside the Archive entrance.

The action rules follow the evidence available to the renderer.

- Readers and smiths use their desks and anvils only after reaching a real work slot. Pausing over the workpiece separates hammer strikes. Command seats use the parapet as support.
- A fresh observed question, approval or plan review can carry a scroll. The original attention mark retains priority. A real dispatch can put a sealed letter in the child's free hand.
- Nine pairs of work positions across six landmarks support two-person worktables. The pair must be working at the same place in the same project, linked by an explicit team or a recent concurrent file observation that includes a writer. Queues and existing reservations take precedence.
- Verified publication releases the existing ship's mooring and unfurls its sails. Replayed, unchanged, contradictory and dry-run evidence cannot manufacture a departure.

### 4. The Four Seasons

The daily light moves from rose stone through a clear overhead key to low honey light, cobalt dusk and silver night. The local lamp clock is independent of the color treatment. Door pools and reflections follow raised entrances. Directional surface tint leaves the authored fire material alone. The shade field and local lights continue using the existing render passes.

Snow settles differently on the parapets, stair shoulders and trampled promenade. Eaves shelter the ground, occupied glass thaws nearby slate, wet footsteps depend on actual foot contacts, and one wind field moves foliage, signs and smoke. Songbirds fly between trees, gulls skim clear water and animals seek cover in storms. Reduced motion holds the poses and suppresses transient effects.

### 5. The Final Illuminations

The desktop header is 44 px high. The sidebar is 216 px open and 40 px collapsed. A 1920 × 1080 desktop view with an open sidebar now has a 1704 × 1036 World canvas at 1×. Camera framing accounts for landmark bounds and the oldest actionable request. Measured labels reserve their actual widths, including uncertainty suffixes. Routine labels yield space in crowds. The mobile profile still uses its own drawer and activity sheet.

Cold starts group short terrain bands into bounded batches. Spare browser time can advance private preparation. The renderer publishes the completed fields and surface together. A changed key, cache hit or disposed renderer supersedes pending work. The terrain bake key advanced to `visual-terrain-v3.6`.

### Verification record

These December 12 measurements use the v0.77.1 texture limits. For the current policy and swarm benchmark, see [Rendering Baselines](rendering-baselines.md#atlas-and-webgpu-upload-counters).

- Compared matching fixed WebGPU views at six authored solar times. The six tracked reference cases also cover the 100-agent workload, snow, the harbor, and both Frontier and ordinary WebGPU night rendering. The twenty-four extra columns and four extra rows required new reference dimensions. The scenes were inspected before acceptance. All reported stable readbacks, zero page errors, zero label collisions, zero unintended body overlaps and zero hidden critical heads. Intentional depth overlaps remain counted separately.
- The 100-agent reference held 101,956,406 bytes of cached textures. The largest cache among the six held 132,285,174 bytes against a 167,411,712-byte limit. These counters cover the texture cache only.
- Checked the complete overlay and world together for every landmark by day at 3× and at night at 2×. Checked daytime and rainy night views on WebGL and Canvas. At 1280 × 720 the presentation opened with 0, 6, 24 and 100 agents and a nine-agent waiting queue, with both sidebar states. A close shot can show only part of a crowd. Offscreen alerts remain available.
- The five opt-in hardware cases cover atlas readback, surface order and device recovery, Harbor reflection bounds, the banked furnace and warm reload, and the Archive crossing and spillway. The warm reload reported one hit and zero bakes. Sampled ground timing on the integrated code passed the 9 ms cap in all four seasonal fixtures.
- The early startup experiment measured the delay spent on terrain during cold page loads. Two runs went from 7.15 and 7.40 seconds to 5.18 and 5.13 seconds on the same district with the new scheduler. The measurements predate the final integration of the other districts. They isolate the scheduling decision and do not predict end-to-end startup on other systems.
- A fresh second run of all six WebGPU cases passed the visual comparison against the reviewed references. The full repository validation passed. The hardware-enabled subset passed 47 tests with zero skips, including all five cases skipped in the ordinary suite.
- The 24-agent WebGPU soak used Frontier at 1440 × 900, zoom 1 and clear noon. After ten seconds of warmup the quieter 20-second run recorded 1,177 animation frame callbacks, 16.7 ms median and 16.8 ms p95, with full quality throughout and zero level changes. The test passed its 60 Hz pacing criteria. A 12-second run alongside validation reached 33.4 ms p95. Another 20-second run under heavy CPU contention reached 66.7 ms p95 with adaptive quality changes. Both missed the pacing target. These measurements describe this host and workload. Repeat with `npm run world:benchmark-fps -- --mode=soak --scenario=dense-24-agents --renderer=webgpu --frontier=on --duration-seconds=20 --warmup-seconds=10 --conditions=12:clear --viewport=1440x900 --zoom=1`.

## Night sky · v0.77.1

At 02:26 on December 12, 2026 the village's moon is below the horizon. When the air is clear the view still has depth. A band of stars arches behind green and violet light, clouds run between two ridgelines, and the water catches light from the capes. The aurora keeps its winter calendar. On other clear nights the star field and distant coast remain. Storm cover hides them. The world grade takes sky transmission from the same weather as the stars. The camera never changes the light falling on the village.

For visual checks, hold clear weather and the village clock at 02:26 on that date. On a 2520 × 1356 World surface at 1×, put the camera at world (0, 392) to expose 142 px of sky and (0, 115) to expose 419 px. Compare July 15 for the summer sky and December 24 for bright moonlight. Include the background, resident world and overlay together when inspecting the horizon. The frozen GPU target alone omits the sky behind it.

The four views use the same simulation and motion settings. In the 142 px comparison the reported sky canvas inventory went from 3,664,504 to 1,760,856 pixels. In the 419 px comparison it went from 3,665,336 to 2,406,808. The sky sheets are allocated only with visible sky, reused across camera pans and released with the sky cache.
