# World Mode Renderer

World mode is the isometric view ClaudeVille shows by default. It renders through one of three backends, chosen once per page (with deferred WebGL2→WebGPU promotion if WebGPU pipelines finish compiling after mount): resident WebGPU (`gpu/GpuWorldRendererWebGPU.js`, Chromium default), resident WebGL2 (`gpu/GpuWorldRenderer.js`, Safari/Firefox/fallback), or Canvas 2D (software rasterizer, no WebGL2, or `?renderer=canvas`). This directory owns the render loop, sprites, camera, weather, lighting, harbor, and particles; it reads from the domain `World` and event bus and never mutates domain state.

The directory is named `character-mode/` for historical reasons; the user-facing surface is "World mode" (paired with `../dashboard-mode/`).

## Topic Contracts

Deep subsystem specifications live in six focused docs under `docs/`:

| Topic | Document | Covers |
| --- | --- | --- |
| Harbor & landmarks | [`docs/harbor.md`](docs/harbor.md) | `HarborState` reducer, `HarborLayout` water routing/berths, `HarborTraffic` / `HarborHulls` / `PixelPennant`, PR cutters, checks, `ChronicleMonuments`, `RepoStones`, `LandmarkActivity`, `OutcomeMends`, `BridgeLanterns` |
| Terrain, coast & scenery | [`docs/coast-water.md`](docs/coast-water.md) | `GroundBake`, `GroundWeatherField`, `TerrainArtifactStore`, `CoastBake`, living water (`SEA-1`–`SEA-3`), `CanvasWaterState`, `WaterReflections`, `SurfaceProjection`, lunar tide, foliage, `PropWinter`, `RoofWeather` (`EN-6`), `VillageWall`, `QuotaTerrace`, wildlife |
| Lighting, grade & weather | [`docs/lighting-grade.md`](docs/lighting-grade.md) | `SolarClock` (`LA-2`), `AtmosphereState` (`V3`, `LA-4a`/`LA-6`/`LA-7`, `RN-1`), `GroundState`/`FrostMelt` (`EN-4`), `GradeEvaluator` (`V6`/`C2`), `ShadeField`/`SunShade` (`SD-1`–`SD-3`), `V5` lights/apertures/lamps, `LamplighterRound`, `EmitterCuts`, Pharos |
| Agents, labels & moments | [`docs/agents-motion.md`](docs/agents-motion.md) | `V7` body motion, `AgentLayerRecords` palette LUT, weapons & effort regalia, routing/bridges/`Pathfinder`, `V8` occupancy/queues/rest seats/living crowd, `C5` labels (`T1`–`T5`), `W3` thoughts, `C4`/`V8` moment staging & audio sync, <a id="the-day-retold"></a>Day Retold |
| Camera & zoom policy | [`docs/camera.md`](docs/camera.md) | Zoom ladder & DPR rungs, shot scales & Auto rest, land-weighted composition, glides & GPU flight frames, follow spring, touch input, `FREE \| AUTO \| AMBIENT`, `A` framing, `V1` capture pinning |
| GPU backends & ladder | [`docs/gpu-backends.md`](docs/gpu-backends.md) | Backend selection & swap, WebGPU/WebGL2 passes, `V9` record layout, `gpu/wgpu/*` Frontier passes, `gpu/wgsl/*` twins, residency/atlas budgets, HDR & P3 roles, hybrid `PostFx`, `V2` quality ladder & pacing |

## Three Waters

The [Three Waters art direction record](../../../../docs/three-waters.md) covers playable terrain, furnishings, weather, and presentation. Check `SurfaceProjection.js` before placing new elevated scenery; walkable height changes require a surface, approach links, and tests in both directions.

## File Ownership

### Core Loop, Input, Camera & Frames

| File(s) | Responsibility |
| --- | --- |
| `IsometricRenderer.js`, `AgentRosterController.js` | World coordinator (event subscriptions, selection, `world:first-frame`, `renderNow()`, `captureFrameBands()`, prototype delegates via `installDelegateMethods.js`) and roster sprite lifecycle, chat/departure, and biography sync. |
| `WorldLifecycle.js`, `installDelegateMethods.js` | Render loop scheduling, `setWorldModeActive` suspension, frame-failure circuit breaker/retry, viewport cache invalidation, and non-enumerable prototype delegate installation. |
| `WorldFrameRenderer.js` | Executes one ordered frame across all backends (`renderWorldFrame`): backdrop, terrain/GPU records, depth pass, grade/PostFX, ungraded upper overlay, and late mark pass. |
| `WorldBackendController.js` | Backend probe/startup, deferred WebGL2→WebGPU swap, `_replaceFxCanvas()`, and failure fallback. |
| `WorldInput.js` | Keyboard shortcuts, click/touch dispatch, hover resolution, and long-press `WorldHoverPlate`. |
| `Camera.js`, `CameraCurves.js`, `CameraDirector.js`, `CameraTourPlanner.js`, `PromenadeRail.js` | Pan, zoom ladder, shot scales, glides, flight frames, spring follow, touch input, tour target planning, Ambient promenade rail, and `FREE \| AUTO \| AMBIENT` ownership ([`docs/camera.md`](docs/camera.md)). |
| `AttentionFraming.js`, `FramingSubjects.js` | Pure world-space fit, shared subject point-cloud/box builders, and ranking for `A` attention framing and director shots ([`docs/camera.md`](docs/camera.md)). |
| `CanvasBudget.js`, `RevealBands.js`, `FramePacing.js` | Effective DPR/backing caps, container hold-colour bands (`0.3`), and 60/30 fps frame pacing (`FP-1a`/`FP-1b`). |
| `Projection.js`, `SurfaceProjection.js`, `TileKey.js` | Pure 2:1 iso tile↔world projections, sculpted terrace elevations/ray-plane picking (`E2_SCULPTED_SITES`), and numeric tile key formatting. |
| `DrawablePass.js`, `SceneCategoryRegistry.js` | Shared depth-sorted pass (`createDepthDrawable`, sorting, culling, `buildGpuRecordsFromDrawables`) and backend scene-category registry (`harbor-hulls`, harbor traffic/wildlife, landmark activity, bridge lanterns). |
| `Postcard.js` | `P` postcard PNG export (`withPostcardFrame` suppresses and verifies 0 text calls; `Shift+P` opens `../shared/PostcardStudio.js`). |
| `InspectionGlass.js` | Hold `G` (when enabled in Settings) for a 220 px inspection lens clipping work labels, names, and attention details. |
| `DebugOverlay.js`, `MomentTally.js`, `BehaviorTelemetry.js` | `Shift+D` renderer/ladder/behavior/ambient diagnostics, `Shift+O` path overlay, per-moment diagnostic counts, and 5-minute rolling behavior rings. |
| `LookStrengths.js` | `[0, 1]` look-strength switches (`sd1`–`sd3`, `nl1`–`nl4`, `ms1`–`ms2`, `gw1`–`gw3`, `sea1`–`sea3`, `la6a`/`la6b`/`la7`, `rn1`, `ey4`, `wx1`) with versioned cache invalidation. |
| `__simfixture__/{AgentSimulator,WorldScenarios,ReplayClock}.js` | Scripted `?sim=1&scenario=<id>` (`&timelapse=1`) simulation fixtures and deterministic replay clock. |

### Terrain, Coast, Water & Scenery

| File(s) | Responsibility |
| --- | --- |
| `TerrainSceneBuild.js`, `TerrainCacheLifecycle.js`, `TerrainTileset.js`, `TerrainArtifactStore.js` | Bake keys, off-frame restaging, artifact/terrain canvas lifecycle & retry, 2:1 Wang luminance sampling, and `schema: 3` IndexedDB terrain artifact cache ([`docs/coast-water.md`](docs/coast-water.md)). |
| `GroundBake.js`, `GroundInputs.js`, `GroundDecals.js`, `GroundWinter.js`, `GroundWeatherField.js` | 1×1 unified land bake (shared lattices/inputs, stone decals, landmark footings, AO, winter snow/frost re-tone) and RGBA8 ground weather/shelter/drying/puddle field ([`docs/coast-water.md`](docs/coast-water.md)). |
| `CoastBake.js`, `CoastField.js`, `SeaContract.js`, `HarborPlanarMask.js`, `WaterReflections.js` | Continuous signed-distance coast field & water lattice, shared sea palette/depth/seam contract, harbor planar water mask, cliffs, static/lit mirror reflections (`HARBOR_PIER_MIRROR_REACH = 4`), `SEA-1`–`SEA-3` living water, and body reflections ([`docs/coast-water.md`](docs/coast-water.md)). |
| `CanvasWaterState.js`, `CanvasWaterGeometry.js`, `CanvasWaterChunks.js`, `CanvasWaterOverlays.js`, `CanvasWaterColumns.js` | Canvas water parity: lattice/swell geometry, deep/cap chunk builders & pooling, step overlay passes, and 2.9 water light columns ([`docs/coast-water.md`](docs/coast-water.md)). |
| `CoastMood.js`, `OuterOcean.js`, `CoastTide.js` | Water mood/Fresnel/mirror rain-break helpers, Canvas water mood & outer-ocean squall/glint layers, and lunar tide quay wet courses & World Ash sandbar. |
| `WorldPixelStamp.js`, `CivicMasonry.js`, `CoastalGardens.js`, `HighlandMasonry.js`, `TidalQuarter.js`, `QuarryCoast.js`, `LimestoneShore.js`, `TerraceWallPattern.js` | Palette packing, raised courts, World Ash skerry, northern headlands, timber quays, aqueduct, natural shoreline, and repeating terrace masonry wall patterns. |
| `SceneryEngine.js`, `FoliageRenderer.js`, `PropWinter.js`, `ReedBeds.js`, `OffshoreScenery.js` | Walkability/water/clump/woodland generation, seasonal/BI-2 canopy remapping & lean frames, winter flora/roofed prop snow, swaying lake/river reeds, and offshore stacks/shores. |
| `StaticPropDrawables.js`, `VillageWall.js`, `IsleLandmarks.js`, `QuotaTerrace.js` | Depth-sorted static props and `lineOcclusionColumns`, ashlar village curtain wall/lanterns/braziers, windmill, and 4-provider Runic Tide-Terrace quota pillars ([`docs/coast-water.md`](docs/coast-water.md)). |
| `AmbientGround.js`, `AmbientEvents.js`, `HorizonLife.js`, `WildlifeRenderer.js`, `WildlifeBudgets.js`, `WildlifeRoutes.js`, `SongbirdRoutes.js`, `SeasonalAmbience.js`, `VillageCalendar.js` | Open-ground splash/firefly mask, deterministic daily ambient schedule, far-sea horizon stamps, clock/weather fauna (budgets, deterministic routes/poses, renderer), inter-tree songbird routes, seasonal drift, and static local-date calendar dressings. |

### Atmosphere, Colour Grade & Lighting

| File(s) | Responsibility |
| --- | --- |
| `domain/services/SolarClock.js`, `AtmosphereState.js`, `VillageWeather.js`, `SkyRenderer.js`, `NightSky.js`, `WeatherRenderer.js`, `WeatherSurfaceMarks.js`, `WetFootsteps.js`, `Wind.js` | `LA-2` real solar day, `V3` weather truth, opt-in forecast knots, `Idyllic` mode, sky/star-cloud/aurora/`LA-6` far-sea layers, `RN-1` depth-tested rain & lightning, damp ground marks/boot tracks, and `C-W3` shared wind ([`docs/lighting-grade.md`](docs/lighting-grade.md)). |
| `GroundState.js`, `FrostMelt.js` | `C-W2` 6-hour wetness, Dec-1 snow cover, `EN-4` `liquidPrecipitation`, and `BI-5`/`EY-5`/`GW-3` frost rise and sun-elevation melt. |
| `GradeEvaluator.js`, `CanvasGrade.js`, `BackdropGrade.js`, `CloudShadowCourses.js`, `DisplayColor.js` | `V6`/`C2` eight-keyframe colour grade, Canvas preimage/grade parity, backdrop vignette/haze, Canvas cloud shadows, and `10.2`/`10.3` HDR/P3 display policy. |
| `RakingLight.js`, `ShadeField.js`, `LightSourceRegistry.js`, `FootprintField.js`, `WorldLightSources.js` | `SD-1`–`SD-3` world-locked shade field (`SHADE_ALPHA = 0.48`), `V5` light record normalization & fire breath, `2.2` RG8 occlusion field, and world light/reflection collection. |
| `EmitterCuts.js`, `EmitterSources.js`, `CanvasPoolMask.js`, `CanvasPoolLights.js`, `LamplighterRound.js`, `LampSilhouette.js`, `MistHalos.js`, `CarriedLantern.js` | Cached emitter masks/sidecars, unlit/lit emitter redraws & Mine cyan crystals, Canvas/hybrid V5 pool mask & light glow, `D4` Lamplighter's Round, `NL-3` standing lamp silhouettes, `MS-2` mist flame halos, and `NL-4` carried lanterns ([`docs/lighting-grade.md`](docs/lighting-grade.md)). |

### Buildings, Harbor & Landmarks

| File(s) | Responsibility |
| --- | --- |
| `BuildingSprite.js`, `buildings/*Painters.js`, `BuildingLabels.js`, `BuildingPlaques.js`, `BuildingLightSources.js`, `BuildingVisualRegistry.js` | Building rendering, `building-column` slicing, per-district painters (`CivicPainters`, `ForgePainters`, `HarborArchivePainters`, `MinePortalPainters`, `WatchtowerPainters`), `T3` plaques, light feet, Pharos flash, and data-driven building profiles. |
| `BuildingPartGates.js`, `EmitterCycle.js`, `RoomGlass.js`, `RoomShadowStamps.js`, `ApertureLights.js`, `NightOccupancyGate.js`, `RoofWeather.js` | Work/door/room/lamp/clock part gates, 8-phase emitter strips, `6.3` lit room glass & 1-bit shadows, `2.4` aperture extraction, tiered night occupancy, and roof snow/wetness/drips/`EN-6` glint. |
| `OpenFront.js`, `BridgeParapet.js`, `GuildFronts.js`, `GuildGestures.js`, `GuildWork.js`, `GuildFurniture.js`, `domain/services/TaskboardBoardModel.js`, `ChimneySmoke.js` | Forge/Tavern front arches, central bridge near-parapet occluder, guild street furniture & `waitGrip` request slips, Taskboard chalk/plan-tab layout, and stepped chimney smoke. |
| `HarborState.js`, `HarborLayout.js`, `HarborTraffic.js`, `HarborEventIngest.js`, `HarborMotion.js`, `HarborMarkPainters.js`, `HarborMomentsAndCards.js`, `HarborHulls.js`, `PixelPennant.js`, `BridgeLanterns.js` | Pure harbor git reducer, water lane/berth geometry, traffic coordinator + ingest/motion/mark-painting/card helpers (PR cutters, checks, C2 parity), directional baked hull strips, pennants, and pond-plank lanterns ([`docs/harbor.md`](docs/harbor.md)). |
| `ChronicleEvents.js`, `ChronicleMonuments.js`, `ChronicleMiniatures.js`, `RepoStones.js`, `LandmarkActivity.js`, `application/OutcomeMends.js` | Chronicle capture, `8.2` release crown & `MonumentRules`, loom miniatures, tiered repo stones, door-ground activity/outcome chits, and `D2` mended-command ledger. |

### Villagers, Routing, Crowd, Labels & Effects

| File(s) | Responsibility |
| --- | --- |
| `AgentSprite.js`, `WorldAgentSprite.js`, `AgentDrawPhases.js`, `AgentRenderCaches.js`, `AgentMotionController.js`, `AgentBehaviorState.js`, `CrowdStepper.js`, `CrowdOrca.js` | Per-agent state, `V7` foot-anchored placement/stride/facing, x-ray/impostor/cell-bound & profile render caches, chat & distress poses, floor-aware waypoint wrapper, body/overlay draw phases, and ORCA crowd avoidance/slot entry ([`docs/agents-motion.md`](docs/agents-motion.md)). |
| `AssetManager.js`, `MaterialRegistry.js`, `SpriteRenderer.js`, `SpriteSheet.js`, `Compositor.js`, `AgentLayerRecords.js` | Manifest/palette loading, material classes, pixel-snapped blits, 8×10 sheets & action strips, `12`-variant robe/rim/LOD composition, and Wave 0 `64×1024` palette-LUT layered rendering. |
| `CodexWeaponPose.js`, `CodexEquipmentRenderer.js`, `WeaponFrames.js`, `CleanEdge.js` | Hand-authored per-frame wrist lookup from `assets/sprites/characters/anchors.json` (`models[id].wristR`) for Codex & Astra bodies, gauntlet painter, cleanEdge world-texel weapon baking, and cached equipment draw/placement. |
| `ClaudeEffortHalo.js`, `NeonEffortPrism.js`, `ProviderEffortRegalia.js`, `CarriedArtifact.js`, `EnvoyPennon.js` | Provider-native apex effort halos/prisms/regalia (`xhigh`/`max`/`ultra`), trailing-hand 6×6 proof artifacts, and remote-peer swallowtail envoy pennon (`Layer 1`). |
| `MovementRouting.js`, `MovementSteering.js`, `HomeDistrict.js`, `BridgeTrafficController.js`, `WalkClearance.js`, `Pathfinder.js` | District routing (`placedToolBuilding`, `homeDistrictFor`), `BR-3` directional bridge lanes & platoon locks, continuous clearance, and 16-sink flow fields + octile A*. |
| `VisitIntentManager.js`, `VisitTileAllocator.js`, `VisitIntentSemantics.js`, `SlotAuction.js`, `OverlayLabelAuction.js`, `RestSeats.js`, `CrowdRoutine.js`, `DayRoutine.js` | `V8` working-visitor predicate, approach files, exact/auction slot solver, staged W5-C plaque/plate/thought auction, rest seats/Tavern tables/candles, living-crowd schedules, and hour-keyed daypart weights. |
| `AgentGroundMarks.js`, `AgentGpuOverlayRenderer.js`, `AttentionPlates.js`, `OverlaySlotPlanner.js`, `ThoughtColumn.js`, `WorldLabelKit.js`, `ToolGlyphBadge.js` | Contact shadows/rings, resident GPU per-agent overlay replay, `T1` attention plates/beacons/tallies, label admission, `W3` thought columns, `C5` label kit, and trade/plan glyphs. |
| `AgentEventStream.js`, `ActionVocabulary.js`, `domain/services/ObservationCertainty.js`, `RelationshipState.js`, `SquadNotice.js`, `CouncilRing.js`, `CouncilRibbon.js`, `CrowdClusterOverlay.js`, `CrowdClusters.js`, `SharedFileKnot.js` | Semantic `tool:result`/`plan:closed` stream, action poses, freshness certainty, parent/child/overlap snapshots, squad notice/tethers/ribbon, cohort auras, and shared-file knots. |
| `ArrivalDeparture.js`, `TrailRenderer.js`, `EffectStamps.js`, `PixelShapes.js`, `ParticleSystem.js`, `RitualConductor.js`, `WorkDownbeats.js`, `MotionClock.js`, `PulsePolicy.js`, `MarkGovernor.js`, `VillageDirector.js`, `VillageDirectorOverlay.js` | Gate arrival/departure columns & comets, bounded recent trails, `C4`/`V8` pixel stamps & moment staging, depth-sorted particles (cap 240), tool rituals/downbeats, shared clock/pulse/mark-pressure governance, and director signals/overlays. |

### GPU Backends & PostFX

| File(s) | Responsibility |
| --- | --- |
| `gpu/GpuWorldPolicy.js`, `gpu/GpuEffectBudget.js`, `gpu/WebglProbe.js`, `gpu/WorldLookConstants.js`, `gpu/GpuCloudField.js`, `gpu/GpuLightBinning.js`, `gpu/GpuRecordContract.js`, `gpu/GpuFrameState.js`, `gpu/GpuRecordLayout.js`, `gpu/GpuFrameReuse.js` | Backend selection, `EFFECT_BUDGET`, WebGL2 raster probe & fence sync, shared water/look constants, cloud noise & light binning, V9 record contract/72-byte staging, pure per-frame uniform resolver, and exact-output reuse ([`docs/gpu-backends.md`](docs/gpu-backends.md)). |
| `gpu/GpuSceneBuilder.js`, `gpu/GpuEmitterRecords.js`, `gpu/GpuAgentAtlas.js`, `gpu/GpuWorldRendererShared.js`, `gpu/GpuTextureCache.js`, `gpu/GpuAlbedoPage.js`, `gpu/GroundCueRecords.js` | V9 scene builder, resident emitter/mirror-accent/water-mask records, agent atlas & walk-strip packer, shared renderer state & residency budgets (`256/160 MiB`), texture LRU, `1024²` albedo paging, and `cueRun` dot batching. |
| `gpu/GpuWorldRenderer.js`, `gpu/GpuWorldRendererWebGPU.js` | Resident WebGL2 and WebGPU world renderers executing identical scene, bloom, present, T1 mark, and late peak mark passes. |
| `gpu/GroundWetShader.js`, `gpu/Firelight.js`, `gpu/SunShade.js` | Side-by-side GLSL/WGSL twins for `GW-1`/`GW-2` wet ground, `NL-1`/`NL-2` firelight ramp/rim, and `SD-2`/`SD-3` receiver cast shade & warm sun lift. |
| `gpu/glsl/{atmosphere,bloom,composite,grade,openSea,particle,rain,scene,water}.js` | WebGL2 GLSL 300 es shader sources for scene, water, open sea, atmosphere/mist, rain, bloom, particles, grade, and composite/marks. |
| `gpu/wgsl/{index,common,grade,seam,water,atmosphere,fatTaps,material,cueRun,openSea,scene,rain,bloom,particle,debugLoad,composite}.js` | WebGPU WGSL shader modules assembled in lockstep with `gpu/glsl/*` (`smoke:webgpu-parity` enforces parity). |
| `gpu/wgpu/{GpuDeviceManager,GpuWgpuPipelines,GpuWgpuTextures,GpuWgpuTimestamps,GpuWgpuUtils,PlanarWaterPass,WaterRippleCompute,WindFieldCompute,VolumetricShaftsPass}.js` | WebGPU device/pipeline/texture/timestamp/usage-flag & WGSL compile utilities plus Frontier planar water mirror, 30 Hz ripple compute, 20 Hz wind/mist compute, and depth-tested volumetric shafts. |
| `postfx/{PostFx,PostFxFeed,PostFxLadder}.js` | Hybrid WebGL2 post-processing pass, per-frame uniform feed, and pacing-true `V2` quality degradation ladder (`FULL → REDUCED → MINIMAL → DISABLED`). |

## Data Sources and Draw Order

World mode reads four source layers: domain `World` (`agents`, `buildings`), static config (`src/config/{constants,buildings,townPlan,scenery,theme}.js`), sprite metadata (`claudeville/assets/sprites/manifest.yaml` including `manifest.palettes`, plus `characters/anchors.json`), and normalized provider `Agent` state (`gitEvents`, tools, status).

`WorldFrameRenderer.renderWorldFrame` runs one sequence across all backends (a `require-canvas-frame` category falls back to the Canvas column):

| # | Step | Resident GPU (WebGPU & WebGL2) | Canvas (hybrid PostFX where noted) |
| --- | --- | --- | --- |
| 0 | Frame setup | `setMomentStage` (`V8`), scene categories, `atmosphereState.update`, `stormStrikeAt`, `groundStateForAtmosphere`, `_syncPropWinter`, `syncRoofWeather`, `_computeFrameLightSources` | same |
| 1 | Sky (`#worldCanvas`) | final `C2` colours (`backdropGraded`) | grade preimage (`ungradeRgb`) |
| 2 | Outer ocean | skipped (composite paints open sea); graded ocean fog, `drawResidentBackdropGrade`, `drawFlashExposure` | `drawOuterOcean` in preimage |
| 3 | Ground | records only (`terrain:static`, `LA-6` far-sea, haze/fog or `MS-1`/`MS-2` shader mist) | `_drawTerrain`, water mood & `CanvasWaterState`, `LA-6` far-sea, puddles, cloud shadows, ground haze/fog |
| 4 | Sky canopy | `_drawSkyCanopy` | same |
| 5 | Ground cues & casts | retained `prepareSemanticGround` + live `recordLiveGroundCues` | `drawGroundSemantics`, building light reflections, building/tree casts |
| 6 | Depth-sorted pass | overlay-safe categories skipped on hidden 2D canvas; native `harbor-hulls` records | all drawables & particles, roof wetness, static smoke wisp, offshore farewells, aerial haze, flash |
| 7 | GPU / PostFX | `latchGpuFrame`, `buildGpuWorldRecords` + reflections + cues + fog + `attentionMarkRecords`, `gpuWorld.render` | hybrid: `poolReceiverMask`, water columns & emitter cuts on overlay, then `postFx.render` |
| 8 | Canvas grade | only if GPU did not render | `_drawAtmosphere` (unless PostFX rendered); non-PostFX water columns & emitter cuts |
| 9 | Upper overlay (`#worldOverlayCanvas`, ungraded) | `armPeakMarks`, weather foreground, functional overlays, talk arcs, `+N` tabs, moments, Director overlays, overlay-safe categories, x-rays, per-agent overlays/names, shared-file plates, plaques, Harbor summary, cue/moment edge plates, `drawPeakMarks` (`drawLateMarks`), letterbox, `T1` ink-only plates, caption, debug | same overlay stack plus fireflies, deferred nameplates, and whole `T1` plates |

Three-canvas stack inside `#characterMode`: `#worldCanvas` (2D scene & pointer target), `#worldFxCanvas` (WebGPU/WebGL2, hidden when inactive), and `#worldOverlayCanvas` (ungraded 2D UI). Grading ownership is exclusive. Detailed GPU pass and reuse rules: [`docs/gpu-backends.md`](docs/gpu-backends.md).

## Depth Drawable Contract

All overlap-aware items enter `DrawablePass.js` via `createDepthDrawable()`:

```js
{
  kind: '<stable-category>',
  sortY: <finite-world-y>,
  sortBand: <optional-order-band>,
  stableKey: '<optional-deterministic-key>',
  salience: 'primary' | 'recent' | 'working' | 'ambient',
  materialId: '<stable-material-source>',
  materialClass: '<known-class>',
  elevation: { base: 0, top: 0, unit: 'sprite-px' },
  emissive: { strength: 0, sources: [] },
  occluder: { mode: 'alpha-silhouette', strength: 1 },
  atlasFrame: null,
  drawFallback(ctx, zoom, context) {},
  buildGpuRecord(context) {},
  hitArea: null,
  payload: <source-object>
}
```

Sort order: `sortY` → `sortBand` → `kind` → `stableKey` → insertion sequence. All nine footprint-bearing buildings emit 16 px `building-column` drawables driven by `FootprintField.frontEdgeFoot` (recessed over `openFloor` verandas; transparent edge columns skipped once masks load). Wide props (`prop.villageGate`, `tavern-arcade`, `bridge.rail.central-river-bridge`) slice via `lineOcclusionColumns()` and must call `invalidateCache()` on drawn-state changes. `updateAgentWorldOcclusion()` sets `_occludedByWorld` and `_worldOccluders` before label admission, driving x-ray silhouettes across all backends. Material encoding: [`docs/material-channel-contract.md`](../../../../docs/material-channel-contract.md).

## Selection Lifecycle

```text
canvas click (WorldInput.js; clicks ending a drag never arrive)
  → attention plate/beacon hit (AttentionPlates.attentionAgentAt) → select & follow
  → camera.screenToWorld(x, y) → _handleClick(worldX, worldY, touch)
      ├── agent hit (front-most, gate departures skipped)
      │     → sprite.selected = true; camera.followAgent(sprite); onAgentSelect(agent) → 'agent:selected'
      ├── building instrument hit (Forge result tile, Taskboard plan tab) → select session
      └── miss → camera.stopFollow(); onAgentSelect(null) → 'agent:deselected'
                 → emit 'building:selected' on building hit, else 'building:deselected'

'agent:selected' (Sidebar / Dashboard / ActivityPanel / World)
  → App.js _bindAgentFollow → renderer.selectAgentById(id) + ActivityPanel.show(agent) (2s detail poll)

'agent:deselected' (World miss, panel close, Escape)
  → renderer.selectAgentById(null) → camera.stopFollow() → ActivityPanel closes

'agent:removed' for open ActivityPanel agent → stop polling, retain departed record read-only
```

`onAgentSelect` routes through `shared/AgentSelection.js` (`emitAgentSelected`, `emitAgentDeselected`).

## Map Constants

From `claudeville/src/config/constants.js`:

| Constant | Value | Used by |
| --- | --- | --- |
| `TILE_WIDTH` | `64` | 2:1 iso projection (`Camera.js`, `Projection.js`) |
| `TILE_HEIGHT` | `32` | 2:1 iso projection (`TILE_WIDTH / 2`) |
| `MAP_SIZE` | `40` | `40 × 40` tile grid; origin `(0, 0)` at north diamond vertex |

Tile `(x, y)` at height `h` projects to `((x - y) * 32, (x + y) * 16 - h)`.

## Event-bus integration

`IsometricRenderer.show()` subscribes to domain events and stores unsubscribers in `_unsubscribers` for `hide()` teardown:

| Event | Renderer effect |
| --- | --- |
| `agent:added` | Creates `AgentSprite` and starts arrival column/walk. |
| `agent:updated` | Updates sprite; explicit `sessionEndedAt` triggers immediate gate departure; returning sessions reverse mid-exit or re-arrive. |
| `agent:removed` | Starts gate departure if not already departed. |
| `subagent:dispatched` | Queues summon comet. |
| `building:active-agents`, `building:selected`, `building:deselected` | Updates presence cache for emitter gating and invalidates idle frame. |
| `camera:auto-camera` | Toggles Auto camera preference. |
| `biography:updated` | Applies earned nicknames to name tags. |

Selection events (`agent:selected`, `agent:deselected`) bridge through `App.js` → `renderer.selectAgentById(id)`. `VillageDirector` emits read-only `village:director`, `village:building-signal`, `village:scene`, and `village:camera-cue` signals (sub-agent returns emit neutral stone `RETURNED` captions, never release parades).

- **Mode & lifecycle suspension:** `mode:changed` calls `setWorldModeActive(mode !== 'dashboard')`. Dashboard suspension stops the render loop, pauses sundial builds (2 s grace for completed shade fields), and releases viewport/GPU/volatile caches while retaining the committed exact source set (sheets, strips, terrain/building/prop sources, channels, atlases) for network-independent return. `ModeManager` cuts in one task; `App.js` restores the camera via `camera.resumeViewPose`. Resource restoration is idempotent and single-flight per generation; one live active World owns exactly one scheduled rAF.
- **Frame error recovery & diagnostics:** The animation callback wraps pacing, update, render, and telemetry with rescheduling in `finally`. Three consecutive failures stop the hot loop, publish `fps:updated(null)` (`FPS idle`), and retry via one lifecycle-owned timer (`resumeAfterFrameFailure`: `1, 2, 4, 8 s`). Any successful frame (including exact output reuse) resets backoff and emits `world:frame-recovered`. `world:frame-error` rate-limits changed signatures to 1/s, unchanged to 1/5 s, and circuit-breaker trips immediately; `App` displays a persistent retry warning until recovery.
- **Boot & first-frame contract (0.3):** `#characterMode` canvases stay at opacity `0` over stepped hold bands (`RevealBands.js`: local-clock band pre-boot, 4 bands on boot first frame, 8 bands on Dashboard switch) until `world:first-frame` fires once per activation (`reason: 'boot' | 'return'`) after opening pose setup (`armFirstFrameSignal`) and bounded async GPU sampling (`96×64` nearest composite after `onSubmittedWorkDone()` / `fenceSync`, 2 s deadline). `ResizeObserver` holds screen centre (`camera.holdCenter`) and repaints synchronously via `renderNow()` (no-op before initial terrain lands).
- **Atomic sprite profiles (PF-3):** Sprite canvases, layout, GPU sources, and cell bounds commit atomically per generation; measured alpha bounds/foot anchors index by canvas identity and content generation (`__cvSourceGeneration`) to avoid rescanning re-baked identical sheets.

## Operator Controls & Cross-Cutting Contracts (`V1`–`V9`)

- **Controls:** Hold `B` / dock **READ** (replaces counts with `READ_VERBS` rows and agent verbs); `A` (cycles/frames `SignalLedger.attentionQueue`, [`docs/camera.md`](docs/camera.md)); **FREE | AUTO | AMBIENT** dock control; `F` (re-frame up to tier 3); `P` (zero-text postcard PNG, `Shift+P` Postcard Studio); hold `G` (**The Glass** 220 px lens); `C` (Council Focus ribbon); `H` (Theatre mode); `Shift+D` (diagnostics); `Shift+O` (path overlay).
- **Aesthetic contracts (C1–C5):** `C1` master palette/value ladder (`src/config/artPalette.js`, `npm run art:analyze`); `C2` one grade evaluator (`GradeEvaluator.js`); `C3` one integer pixel grid (walking bodies ride backing-pixel grid at whole `k`); `C4` effect grammar (`EffectStamps.js`: Minor ≤ 400 ms, Medium ≤ 1.2 s, Major ≤ 2.5 s, gold = verified success only); `C5` Press Start 2P 8/16 px & Departure Mono 11/22 px, tiers `T1`–`T5`.
- **Waking Isle contracts (`V1`–`V9`):**
  - **V1** capture pinning (`poseWorld`, `window.cameraSet`) → [`docs/camera.md`](docs/camera.md)
  - **V2** pacing-true quality ladder (`PostFxLadder`, `EFFECT_BUDGET` receipts) → [`docs/gpu-backends.md`](docs/gpu-backends.md)
  - **V3** pure environment truth (`AtmosphereState`, `GroundState`, `Wind`; `NL-4` carried lanterns follow place/clock only) → [`docs/lighting-grade.md`](docs/lighting-grade.md)
  - **V4** stepped `MotionClock` & palette cycles (no multiply/crossfade) → [`docs/motion-budget.md`](../../../../docs/motion-budget.md)
  - **V5** light records, 2.2 occlusion, 2.4 apertures, 2.9 water columns → [`docs/lighting-grade.md`](docs/lighting-grade.md)
  - **V6** colour script & `SEA-1`–`SEA-3` water saturation caps → [`docs/lighting-grade.md`](docs/lighting-grade.md), [`docs/coast-water.md`](docs/coast-water.md)
  - **V7** foot-anchored body placement, `SPEED_RUNGS`, facing writer → [`docs/agents-motion.md`](docs/agents-motion.md)
  - **V8** `isWorkingVisitor`, reserved chrome rects, `resolveMomentAnchor`, `8.3` audio sync → [`docs/agents-motion.md`](docs/agents-motion.md)
  - **V9** 72-byte GPU record layout, samplers & channels → [`docs/gpu-backends.md`](docs/gpu-backends.md), [`docs/material-channel-contract.md`](../../../../docs/material-channel-contract.md)

## Adding a Building

1. Add a validated entry to `BUILDING_DEFS` in `claudeville/src/config/buildings.js` (`type`, `x`, `y`, `width`, `height`, `label`, `shortLabel`, `icon`, `description`, `district`, `capacity`, `visualTier`, `labelPriority`, `entrance`, `visitTiles`, `walkExclusion`, optional `openFloor` for walkable verandas/bays behind `OpenFront.js` arches). Keep footprint, entrance, visit tiles, and exclusions within `0..MAP_SIZE-1` off water and other footprints.
2. Add or reuse a `BuildingVisualRegistry.js` profile (labels, sprites, lights, emitters, `smokeTop`, overlays, split rules, `windowRectBounds` sitting ≥ 60 % on emissive sidecar). Keep custom painters narrow in `buildings/*Painters.js`.
3. Extend `WorldInput.js` or `BuildingSprite.hitTest` only if custom picking/hover behavior is required.
4. Run `npm run world:validate-buildings && npm run world:validate-terrain`, then reload (zero build step).

## Frame and Update Notes

- **Render loop:** `requestAnimationFrame` with `frameSleepMs` timer sleep on fast panels (`frameId === -1` while sleeping); single update tick per frame, no fixed timestep.
- **Deterministic QA:** Use `?sim=1&scenario=<id>` (e.g., `waiting-on-user`, `quota-rate-limit`, `failed-push`, `release-parade`, `building-inspection-replay`, `squad-distress`). Run `npm run verify:render` for automated screenshot/console evidence; compare hardware WebGPU baselines via [`docs/rendering-baselines.md`](../../../../docs/rendering-baselines.md).
- **Terrain & caching:** Add static terrain detail as a bake pass (`ground-splat`, `coast-field`, tile passes) and bump its pass/scenery revision rather than drawing per frame.
- **Subscriptions & motion:** Store every event-bus unsubscribe handle in `_unsubscribers` and tear down in `hide()`. Every new motion-bearing feature must obey [`docs/motion-budget.md`](../../../../docs/motion-budget.md) (check `motionScale`, declare a pulse band, use `PulsePolicy.js`, ship a static reduced-motion fallback).
