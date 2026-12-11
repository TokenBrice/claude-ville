# Three Waters

ClaudeVille art direction and implementation plan · December 2026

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
