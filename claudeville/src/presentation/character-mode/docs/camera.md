# World Mode — Camera, Zoom Ladder & Director Policy

Authoritative contract for the zoom ladder, shot scales, land-weighted composition, glides, flight frames, touch input, and camera ownership (`Camera.js`, `CameraCurves.js`, `CameraDirector.js`, `CameraTourPlanner.js`, `PromenadeRail.js`, `AttentionFraming.js`, `FramingSubjects.js`). Back to [World Mode Router](../README.md).

## Zoom Ladder & DPR Scaling (`Camera.js`)

Use the mouse wheel or `+`/`-` (`Camera.zoomByStep`, preserving follow) to step camera zoom. Browser zoom can also change canvas backing DPR (`CanvasBudget.js`).

- **Resting rungs:** Logical tiers `{1, 2, 3}` scale to whole backing pixels per world texel (`k = zoom × backingDpr`).
  - When `Math.round(backingDpr) >= 2` (including `backingDpr = 1.5` at 150 % display scaling), the ladder adds a `k = 1` survey rung (`1 / backingDpr`).
  - At backing DPR 2, zooms `1.5` and `2.5` are manual half-rungs (`k = 1..6` as `k / 2`: `[0.5, 1, 1.5, 2, 2.5, 3]`). Half-rungs are never automatic shot scales.
  - From DPR 1.5 up to (excluding) 2, the extra `k = 3` rung (`3 / backingDpr = 2.0`) also participates in automatic framing (`[0.6667, 1.3333, 2.0, 2.6667, 4.0]`).
- **`DEFAULT_FRAME_TIER = 3`** (used by explicit `F` re-frames, which include half-rungs and fall back to the survey shot when the target box spans ≥ 60 % of the island).

## Shot Scales & Auto Rest (4.1, MB-1)

Automatic framing sizes shots by visible world area (`shotScaleTiers(viewportW, viewportH, ladder)` -> `camera.shotScales`, `shotZoom`, `shotTier`), recomputed on every viewport resize:

- **Survey (`SURVEY_TIER`):** Highest eligible shot tier showing ≥ 95 % of the island diamond, else none.
- **Wide / Medium / Close:** Eligible shot tier log-nearest `1.4e6` (wide), `0.55e6` (medium), and `0.2e6` (close) world px².
- **Auto rest (`Camera.autoRestTier()`):** Ordinary Auto's cap, the opening dolly, and villager follow settle on `medium`, floored on a non-mobile canvas (`>= 960` CSS px wide) at the first eligible shot rung `>= 2` wherever that rung still shows `>= 240,000` world px².

| Viewport (CSS px @ DPR) | Survey | Wide | Medium | Close | Auto Rest |
| --- | ---: | ---: | ---: | ---: | ---: |
| `1440×900 @ 1` | none | `1` | `1` | `2` | `2` |
| `1920×1080 @ 1` | none | `1` | `2` | `3` | `2` |
| `2560×1440 @ 1` | `1` | `2` | `2` | `3` | `2` |
| `5120×1440 @ 1` | `1` | `2` | `3` | `3` | `3` |
| `1512×982 @ 2` | `0.5` | `1` | `2` | `3` | `2` |
| `1080p @ 1.5` (150 %) | none | `0.6667` | `1.3333` | `2.0` | `1.3333` |
| `1440p @ 1.5` (150 %) | `0.6667` | `1.3333` | `1.3333` | `2.6667` | `2.0` |

- Mobile canvases keep `wide` on tier 1.
- At DPR 2, Ambient wide rests at `z1` (`scales.wide`), not the `0.5` survey. Where `wide` and `medium` meet (e.g. `2560×1440` both `z2`), Ambient wide steps out to the survey (`z1`, MB-1) so broadcasts open wide before dollying in.

## Land-Weighted Composition & Calm Auto (4.2, W5.1, W5.2)

- **Sea cap (`landWeightSeaCap`):** Automatic owners (`system`, `director`, `idle-auto`, cues, Ambient, tour) never rest on more than `max(0.30, 1 - islandArea / viewArea + 0.05)` sea when the subject allows it. The centre steps 16 world px toward the island centroid until sea share meets the cap (and on roomy views, island centre sits within 10 % of frame centre) without pushing the subject inside a 12 % inner margin.
- **Landmark clearance (`keepLandmarks`):** Using `camera.setSpriteMetrics` (building dims/anchors/alpha masks plus Windmill and Runic Tide-Terrace pillar crowns), automatic poses shift on the 16 px grid at fixed zoom to minimize crown overshoot above the viewport or reserved chrome (`shared/ReservedRects.js`), then plate overshoot (24 px above crown), then move distance — never pushing subjects into the 12 % margin, dropping visible villagers, or increasing sea share.
- **Clamp pads & Auto cadence:** Automatic land owners (`composesForLand`, except `cue:release`) clamp to `max(96, 12% view)` world px past island corners (`clampPadFor`); manual pan, follow, and resting clamp keep `max(220×160, view / 2.2)`. Ordinary Auto moves at most once per 45 s past a 26 % dead zone (Ambient 18 %, cues 22 %), stays still while `>= 80%` of live feet stand inside the inner 80 % (`frameShowsVillage`), never zooms in uninvited from `wide`, and never pulls a settled `medium` view back to `wide`. Idle breath runs only above tier 1.

## Opening Shot, Glides, Flight Frames & Follow (4.5, 4.6, M4, PT-2/PT-5)

- **Opening shot (`establishingShot`):** Boot fades in on the whole island at `survey` (or `wide` when no survey fits, landmark-cleared when `_skyRoomPose` returns null), placing the sea horizon at `11%` (10–12 %) of viewport height where vertical slack permits (with ≥ 4 % under the island; no other automatic shot shows the horizon, M8). Holds `1600 ms`, then runs one `2400 ms` continuous dolly (`OPENING_DOLLY_MS`) onto the densest active district cluster (excluding gate/Portal-entering walkers) at `medium`. Scenarios play the opening unless `camera.opening: false`; `setCameraPose` cancels any glide in flight. Reduced motion cuts.
- **Glides & wheel (`CameraCurves.js`):**
  - Wheel and `+/-` run a `150 ms` `easeOutCubic` log-zoom step. Pure horizontal scroll is ignored; arrow keys pan unless focus is inside UI chrome.
  - Director glides use `easeInOutCubic`; Ambient/tour glides use `easeInOutSine`. Duration: `clamp(600 + 0.55 * screenPx + 350 * |log2(z1/z0)|, 700, 2400)` ms (Ambient `×2.2`, capped at `5 s`).
  - `planGlide` / `sampleGlide` move screen centre and log-zoom together on one continuous dolly (`(1 - r^-e) / (1 - r^-1)` zoom-weighted share), landing snapped to a whole backing pixel on the target resting rung. Aborting mid-flight triggers `_settleToRestingZoom()` (`150 ms` ease or reduced-motion snap) so pixel art never rests fractional.
  - On Canvas (`Camera.fatFlight === false`), glides plan stepped across logical rungs (≥ 75 % frames at integer `k`, rung steps `150–450 ms`, soft-follow `ZOOM_STEP_MS = 450 ms`).
- **GPU flight frames (4.6, PT-2/PT-5):** When camera pose moved since the last GPU frame (glide, tour, follow/soft-follow, momentum, zoom step — never drag or idle drift) at `k >= 2`, `WorldFrameRenderer` latches unrounded `Camera.renderOffsetGpuX/Y`. Whenever `k` or offset is fractional, `u_fatPixels` enables coverage-blended fat-pixel sampling (`sampleAlbedo`, `wgsl/fatTaps.js`) for albedo, emission, terrain water chain, atmosphere courses, and open sea (sidecars stay nearest; ground cues set `fatOptOut`). Resting frames bypass fat-pixel sampling byte-identically.
- **Follow:** Followed villagers ride a `28% × 22%` composition window aimed 6 % above them on a critically damped spring (`criticalSpringStep`, `ω = 3.5/s` return, `ω = 1.2/s` idle relax). Entry takes `500 ms` settling at `shotZoom('medium')`, preserving user zoom when switching between followed villagers at `>= wide`. Mouse drag slop is `8 CSS px`. `resumeViewPose` restores the exact pose on World→Dashboard→World return.

## Touch & Pen Input (`Camera.js`, `WorldInput.js`)

Pointer Events for `pointerType !== 'mouse'` use separate `pointerId`-keyed state without altering mouse dragging:
- Non-passive `pointerdown` calls `preventDefault()` to suppress compatibility mouse events; `#worldStack` carries `touch-action: none`.
- One-finger drag pans past `8 CSS px` slop (stopping follow/glides/drift only past slop so taps still select); two-finger pinch zooms around live midpoint and settles on the nearest resting rung (no fling); ~`500 ms` hold opens `WorldHoverPlate`.
- Native `click` remains the sole activation route: pans, pinches, and long-presses mark their click consumed (swallowed on `#worldStack` within `650 ms`). Non-mouse clicks gain a `22 CSS px` agent slop (`ceil(22 / zoom)` ship hit slop) on miss.

## Camera Modes, Attention Framing & V1 Pinning (`CameraDirector.js`, `AttentionFraming.js`)

- **FREE | AUTO | AMBIENT (9.1, 4.4, C6):** One segmented dock control (`App._initCameraModeControl`). FREE/AUTO persist `cv-auto-camera`. AMBIENT (`cv-ambient-standing`, M8) cycles wide active-district overview → patient lateral glides to busiest work cohort (`subjectIds` within building + 3 tiles) at `medium` → earned incident chapter with letterbox → wide, with `20–30 s` holds and factual lower-third captions. Any genuine input revokes Ambient and lights its hollow gold resume pip — **Ambient never re-arms on a timer**; Dashboard return reclaims standing Ambient unless operator intervened. Reduced motion holds one static wide overview.
- **`A` attention frame (4.3, `AttentionFraming.js`):** Walks `SignalLedger.attentionQueue` (urgent agents, then `isYourMove` leads, oldest first). One urgent agent (or none + your-move lead) selects immediately; multiple urgent agents frame the full set ranked by `awaitingSince` (including destinations for walking/pending bodies, `32 CSS px` padding, transit capped at `scales.medium`) with an explicit excluded count when geometry cannot fit all, holding via `softFollowWorldBox` up to `12 s` (ending after `1.5 s` stillness or any input/selection/`F`/Ambient).
- **V1 capture pinning:** Capture tools pin poses via `poseWorld` (`scripts/smoke/support/world-bench.mjs`): `cv-auto-camera = 0`, `cameraDirector.setAutoMode(false)`, `camera.abortDirectorGlide()`, `camera.noteUserInput()`, `renderer.setCameraPose({ x, y, zoom })` (`window.cameraSet`), and `atmosphereState.setTimelineMode('fixed')`.
