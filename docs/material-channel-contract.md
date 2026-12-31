# Semantic Drawable, Material, and Atlas Contract

This contract feeds both GPU-resident World backends: WebGPU (the Chromium
default) and WebGL2 (the default elsewhere; `?renderer=webgl` forces it).
`?renderer=canvas` selects the Canvas-2D fallback.
Albedo PNGs remain authoritative. Material data, sidecars, atlases, and GPU
records are optional and use deterministic defaults.

## Runtime Invariants

- Canvas mode loads and draws the original albedo paths exactly as before.
- `AssetManager` only loads atlases and companion channels after an explicit
  `loadMaterialAssets()` call or `new AssetManager(path, { materialAssets: true })`.
- A missing optional sidecar or atlas never loads the checker placeholder.
- Albedo and every channel use nearest sampling. One authored albedo pixel stays
  one sampled renderer pixel at integer zoom tiers.
- Labels, bubbles, primary marks, and debug UI remain outside material grading.
- Material response is palette-stepped, not smooth PBR shading.

## Semantic Drawable Record

`DrawablePass.createDepthDrawable()` preserves the legacy `draw()` method and
adds the following fields:

```js
{
  kind,
  sortY,
  sortBand,
  stableKey,
  salience,       // primary | recent | working | ambient
  materialId,
  materialClass,
  elevation,
  emissive,
  occluder,
  atlasFrame,
  drawFallback(ctx, zoom, context),
  buildGpuRecord(context),
}
```

`draw` remains an alias of `drawFallback`; existing Canvas call sites do not
change. `buildGpuRecordsFromDrawables()` walks the already-sorted stream and
adds `drawOrder` without reordering painter semantics. Batching
(`buildStableGpuBatches`) only combines consecutive compatible records.

`summarizeDrawableLayers()` exposes counts by material plus GPU-ready,
emissive, and occluder counts for Shift-D integration. `AssetManager` exposes a
more detailed `materialDebugSnapshot()`; neither seam draws UI by itself.

## Material Vocabulary

Stable material classes, in numeric encoding order, are:

| Index | Class | Intended response |
| ---: | --- | --- |
| 0 | `unlit` | Safe default; albedo only |
| 1 | `stone` | Restrained key light, modest wetness |
| 2 | `timber` | Warm, low reflection |
| 3 | `metal` | Strong stepped key response |
| 4 | `foliage` | Wet receiving surface, low reflection |
| 5 | `fabric` | Soft response |
| 6 | `earth` | Matte, darkens when wet |
| 7 | `cobble` | Wet receiving surface |
| 8 | `water` | Reflection-eligible, non-occluding |
| 9 | `glass-rune` | Reflective and optionally emissive |
| 10 | `fire` | Semantic emission, no key-light response |

Append new classes; never reorder these indices. The authored key convention is
warm light from screen upper-left. The GPU sun-key material response
(`applyAuthoredSunBand`) retires the earlier `0.86` clear-sun dim on land,
fabric and unlit surfaces (relaxed 2026-11-23, operator decision "clearly
sunny"): base `1.00`, with a `1.08` sunlit step on high-response stone and
metal (water keeps its `0.86` band until SEA-1 fades it), and by itself infers
no roof or wall normal. With look `sd2` above 0 (SD-2,
`gpu/SunShade.js` `sunShadeStep`, right after the band and before the grade) a
sprite fragment then drops one stepped course where another mass's shadow falls
on it (cast shade), read from the shade field (*Sun shade field*, below). A
face turned from the sun takes no step: the art already paints that side
darker, so nothing is added that does not move with the sun. The faces are the
ones the local-light loop reads (the 2.3 surface code or a landmark's analytic
footprint, below): a right wall (face 2) is turned all day, the authored sun
standing screen-left, and is never stepped; a left wall, a roof or a raised
deck takes the massing's verdict at its drawn position (lit, in cast shade, or
turned, which keeps it out of the cast test its own mass would always answer),
so a roof texel is judged at its true height, which its surface code does not
hold. The step has one weight all day (a low sun is a weaker light) and is
gone, with the ground layer, once the real sun is at or under the horizon.
Emitting texels are exempt in proportion to their emission; additive batches,
`screenSpace` marks and `shadeExempt` records (an action-needed villager's
body, a petitioner's candle) are never stepped; and ground-self records keep
the SD-1 ground layer, so no texel is darkened twice.

## Manifest Fields

All fields are optional for ordinary assets:

```yaml
materialClass: stone
atlasFrame: { atlas: world-pilot, key: building.command }
elevation: { base: 0, top: 240, unit: sprite-px }
emissive:
  strength: 1
  sources:
    - { id: emissive.command.windows, kind: windows, geometry: registry.windowRects, strength: 0.72 }
    - { id: emissive.command.braziers, kind: fire, geometry: emitters.torch, strength: 1 }
occluder: { mode: alpha-silhouette, strength: 1, horizonY: 112 }

# Only add these after the companion PNG exists and was reviewed:
materialSidecar: true
emissiveSidecar: true
occluderSidecar: true
```

Every emissive source needs a stable semantic `id`. `BuildingVisualRegistry`
owns landmark geometry such as windows and effect anchors; light placement
remains under `LightSourceRegistry`/building light records.

### Companion Paths

`true` derives a companion path beside albedo:

| Albedo | Channel | Derived path |
| --- | --- | --- |
| `buildings/building.command/base.png` | emissive | `base.emissive.png` |
| `characters/agent.claude.opus/sheet.png` | material | `sheet.material.png` |
| `buildings/building.command/base.png` | surface (`surfaceSidecar: true`) | `base.surface.png` |
| `terrain/terrain.shore-shallow/sheet.png` | occluder | `sheet.occluder.png` |

A string value is an explicit path. Absent/false means “use generated defaults,”
not “load a missing file.” Sidecars must exactly match albedo dimensions and may
not extend alpha beyond albedo.

## Channel Encoding

The committed pilot atlas has identical rectangles and padding in every channel:

- `albedo`: original RGBA pixels.
- `material`: R = stable material-class index; G reserved, except on character sheets and action strips, where its low six bits are the Wave 0 `recolorCode` (0 keeps the albedo, 1-31 a robe colour, 32-34 a trim anchor; authored by `scripts/sprites/author-roster-channels.mjs` from `characters/roster-palettes.json`), and in the baked terrain map (see below); B reserved; A = albedo alpha.
- `emissive`: authored RGB with A as contribution; transparent black by default.
- `occluder`: R = authored height (zero in the flat default), G = occlusion
  strength, B = surface code on surface-coded landmarks (*Occluder channel
  contract*, below), A = albedo alpha. `mode: none` is transparent.

**Photometric relief (`surface-v1`).** This separate RGBA8 data page augments
the landmark occluder. `scripts/sprites/bake-depth-channels.mjs` writes the
following bytes at albedo resolution. Clear all four bytes outside the silhouette.
Read these values as data. Alpha contains flags and occlusion, never opacity.

| Byte | Interpretation |
| --- | --- |
| R, G | Little-endian H16, `round(heightPx × 16)` in 0–65535. Decode as `(R + 256 × G) / 16` world px above the support. |
| B | Octahedral normal ID 0–63 (`oct64`). Low three bits select x, next three y. Decode the 8×8 grid, unfold and normalize. |
| A | Bit 7 valid, bit 6 `protectInk`, bits 5–4 curvature, bits 3–0 ambient occlusion (divide by 15). |

`gpu/GpuSceneBuilder.js` resolves a page against the sprite bounds and
registers its key, source, offset and support height. The 81 shipped pages
fit within WebGPU's 96-page cap (512 px per side). The SurfaceDepth pipeline
reuses group 0 binding 15 for this page. In `gpu/wgsl/scene.js`,
`sampleSurfaceV1` requires the `surfacePage` flag and Frontier depth bit.
It accounts for a paged albedo's origin and `batch.surfaceOffset`, then uses
`textureLoad`. Out-of-range, invalid or malformed normal samples leave the
terrain, occluder or foot-based depth fallback in place.

A valid sample supplies `batch.supportH + heightPx` even with Surface Relief
Off. Lighting uses the normal for sun and local lights, with AO and curvature
modulating the relief. Protected ink retains its line. The display setting
drives `frame.surfaceReliefStrength` (Off 0, Subtle 1, Rich 1.65).

The baked terrain material map holds one RGBA texel per 4×4 world pixels.
In mixed water blocks, bits 0–3 of G mark exposed 2×2 wet-sand cells in row
order from the top left. B holds their original land class. Both scene
shaders use B on the two wet-sand palette stops after swash, including each
covered sample during a glide. Foam and water stops keep the class in R.

The GPU samples the occluder companion separately from the raw material map.
Material alpha also marks presence: opaque class zero is authored unlit, not
the provider fallback. Nonzero occluder alpha marks authored geometry: R
(including zero) replaces the record's elevation (loc2.z); uncovered pixels
keep it. Agent geometry follows the same atlas slots and update cadence as
albedo, including padded equipped Codex frames; since B.2 it rides the packed
geometry map (below) instead of an occluder atlas.

Generated emissive defaults come only from named semantic sources and existing
window/light anchors. The tooling does not infer emission from luminance.

Every building ships an authored `base.emissive.png` (Command, Tavern,
Archive, Forge, Mine, Task board, Harbor, Portal, and the Lighthouse
`building.watchtower`); lit panes live only in the sidecar and the
albedo keeps dark glass. `BuildingSprite.roomGlassGate` admits warm amber at
0.75 for arrived occupants by day, without bloom or street pools. Night
targets are 1.0 for an arrived occupant, 0.6 for a routing session and 0.40
for the keeper in room 0. Only a night gate above 0.5 qualifies for an
aperture pool. See [Rooms](building-style-contract.md#rooms-per-room-light).
Generated emission for a building without a sidecar
(`scripts/sprites/atlas-bake.mjs`, `geometry: registry.windowRects`) reads each
rect through `BuildingVisualRegistry.windowRectBounds`, the same glass-centre
convention `BuildingSprite` and the window tests use.

Each frame has a two-pixel extruded gutter to prevent atlas bleeding. Runtime
sampling is still nearest; gutters protect edge texels when future passes sample
near frame boundaries.

## V9 GPU Record Layout, Samplers, Typed Uploads and Channels

The resident renderer draws **one instance per record**
(`drawArraysInstanced(TRIANGLE_STRIP, 0, 4, n)`, every attribute at divisor 1,
the strip corner from `gl_VertexID`). WebGL2 has no base instance, so each batch
re-points its attributes at its own byte range (`_pointRecordInstances`).

The layout below has one owner, `gpu/GpuRecordLayout.js`, so every world
backend stages from the same bytes: `RECORD_LAYOUT` / `RECORD_OFFSETS` (field
byte offsets), `RECORD_HEAD_BYTES` 48, `RECORD_INSTANCE_BYTES` 72,
`recordHasDefaultTail`, `writeGpuRecordInstance(f32, u16, byteOffset, record,
tail)` and `stageGpuRecords(batches, staging, { fullTail })` (one growable
buffer from `createRecordStaging()`; sets each batch's `tail`, `cueRuns`,
`instanceOffset`, `count`; `fullTail` stages every record at 72 bytes for a
backend with base-instance draws). `assertRecordStride(stride)` checks the
field table tiles the record at module load and rejects any other stride: a
WebGPU storage struct must use scalar lanes (stride 72), never `vec4` lanes
(stride 80). The uint16 pairs are little-endian, so a reader of 32-bit lanes
takes each lane's low half first.

| Loc | Type | Fields | Bytes |
| --- | --- | --- | --- |
| 0 | `FLOAT x4` | rect `(x, y, w, h)`, world px (backing px, top-left origin, for a `screenSpace` record) | 0-15 |
| 1 | `FLOAT x4` | uv rect `(u0, v0, u1, v1)`; a paged record's rect addresses its slot in its page layer | 16-31 |
| 2 | `FLOAT x4` | `(alpha, material, elevation, emissive)` | 32-47 |
| 3 | `USHORT x4` | `(page layer, gate x 65535, ramp, flags)` | 48-55 |
| 4 | `USHORT x4` | `(depth key, footY, frontCornerX, frontCornerY)`; receiver coordinates are integer world px + 32768 | 56-63 |
| 5 | `USHORT x2`, `vertexAttribIPointer`, flat | `(ownerSlot, landmarkId)` | 64-67 |
| 6 | `USHORT x2`, `vertexAttribIPointer`, flat | `(flags high half, variant or alpenglow row)`: flags 65536 and up; a `recolorIndex` record's crowd variant (0-11), else its alpenglow row | 68-71 |

Continuous values stay float32, so the instanced frame is hash-identical with the
six-vertex staging it replaced. A batch whose records all hold the default tail
(locs 3-6: page layer 0, gate 1, no ramp, recolour row or flags, depth key 0,
footY -1, frontCorner `(0, -1)`, no identity, no variant or alpenglow row) stages the 48-byte
head only and reads the tail as constant generic attributes: terrain, ground
marks and every ground-cue chord. A cue batch holding dot runs and a batch holding building or
tree ground casts stage the tail (their flags).

**Flags** (`GPU_RECORD_FLAGS` in `gpu/GpuWorldPolicy.js`: loc3.w carries
1-32768 and loc6.x, the high half, 65536 and up; both readers rebuild one
32-bit word). One bit per meaning, never reused. `assignGpuRecordV9Fields`
packs bits 1-256, 1024, 4096 and 8192, and since Wave 0 bits 16384-2097152,
from the record's booleans (the Wave 0 bits also from its own `flags`); the
mark and cue producers set `flags` directly; `wgsl/common.js` generates the
WGSL `RECORD_FLAG_*` constants from the same object. Bit 2048 is held for the
2.8 lamp-shadow twin (look `nl3`). `GpuWorldPolicy.js` accepts `faceKeyed`
as an alias of `faceGrade`. The following high bits include CPU pass
selection as well as shader inputs.

| Bit | Name | Writer | Reader |
| ---: | --- | --- | --- |
| 1 | `writesDepth` | the writer's per-kind opt-in (`GpuSceneBuilder.stampPainterDepth`: buildings, props, bodies), kept only at alpha 1 and normal blend | no shader test: it joins the batch key, so the batch draws with `depthMask` true (WebGL2) or a depth-writing pipeline variant (WebGPU) |
| 2 | `reflect` | `WaterReflections` (3.11 body twins), `HarborHulls` (3.8 hull twins) | vertex: mirrors the rect about its base row; fragment: only over coast flag `water`, every fifth row dropped, a whole-texel row ripple, three Bayer alpha courses (0.42 / 0.28 / 0.16), 38 % toward the local water stop, no local lights |
| 4 | `fatOptOut` | `ground:semantics` (4.6: its texels are backing pixels) | the batch's first record turns the flight-frame fat-pixel taps off (`u_fatPixels`, `batch.fatPixels`) |
| 8 | `screenSpace` | mark records (`AttentionPlates.attentionMarkRecords`, `inkMarkRecords`) | vertex: loc0 is in backing px and passes straight through, skipping world→screen, so pan and zoom never move it; `originFrac` 0; never paged |
| 16 | `surfaceCode` | `GpuSceneBuilder` landmark records whose manifest entry says `surfaceCode: true` (their glass and roof-weather patch records inherit it) | fragment: occluder R is the true height, B >> 6 the face class (*Occluder channel contract*) |
| 32 | `packedGeometry` | `AgentGpuOverlayRenderer` body records carrying a packed material + geometry map (B.2) | fragment: geometry comes from the material map (*Occluder channel contract*) |
| 64 | `receiverAxis` | `HarborHulls` hull records (3.8) | light loop receiver class 4: wraps round the vertical axis at `frontCornerX` like a body, never lit by an attention light |
| 128 | `cueRun` | `GroundCueRecords` dot runs (B.3) | vertex (`GroundCueRecords.CUE_RUN_GLSL`, `wgsl/cueRun.js`): loc1 holds four packed 24-bit integer words, not UVs; the batch draws `CUE_RUN_VERTICES` vertices per instance (a triangle list) and rebuilds each dot's rect and swatch uv |
| 256 | `groundCast` | `GpuSceneBuilder` building and tree ground casts (2.9) | fragment: over coast flag `water` and not `covered`, alpha x `RakingLight.GROUND_CAST_WATER_SHARE`, broken by the water column's ripple rows |
| 512 | `actionMark` | mark records with role 2 (T1 status pixels, the C4 verified-success peak cream) | mark pass: `MARK_P3_FRAGMENT` (WebGL2, P3) and `markRolesFs` (WebGPU, HDR/P3) apply the role; counted into `markRoleRecords` / `lateMarkRoleRecords` |
| 1024 | `seaFret` | `WorldFrameRenderer.groundFogRecords` (LA-7), set while the `la7` land share is below 1; the record's alpha is that share | fragment (`seaFretAlpha`): over coast flag `water` and not `covered`, and off the coast lattice, the bank keeps alpha 1; elsewhere the record alpha |
| 4096 | `sunSelf` | SD-2: `AgentGpuOverlayRenderer.getGroundRecords` on a villager's sun trail (its own `cast` ground mark while the resident path reads the shade field), and `GpuSceneBuilder.recordForProp` on a prop the field holds as a mass of its own (`config/landmarkMassing.js` `PROP_MASSING`: the windmill) | fragment (`gpu/SunShade.js`), only while the shade field is bound: a ground-self record is discarded wherever the field's ground rule already shades its texel (trail and shade never add, and a body crossing a shade edge hands its shadow over texel by texel); an upright record takes the massing's verdict at its drawn position instead of the ceiling at its foot, so it is never under its own mass |
| 8192 | `shadeExempt` | SD-2: `AgentGpuOverlayRenderer.setFrameRecord` on the body of an action-needed villager (waiting on you, errored, rate-limited; not a departed tableau), `AgentSprite` on what lies on that body (the rate-limited frost tint, a snow course) and on a petitioner's floor candle | fragment (`gpu/SunShade.js`), only while the shade field is bound: the record is never stepped, so attention loses nothing in the sun's shade |
| 16384 | `recolorIndex` | `GpuSceneBuilder` body and layer records that won an `agentPaletteLut` row (`record.recolorRow`, loc3.z; the crowd variant in loc6.y) | fragment (`indexedAlbedo`, WebGL2 and WGSL): reads the texel's 6-bit `recolorCode` from the packed geometry's B bits 1..6 and looks it up in that row of `u_paletteLut` (0 keeps the albedo, 1-31 a robe colour, 32-34 a trim shift) before any filtering or lighting; a robe entry with LUT alpha 254 (moved by an authored `robeTurns` turn) also supplies the emission colour of its emissive texels; a recolour record never takes the 3.5 ramp response |
| 32768 | `faceGrade` | Surface-coded building records | Face-dependent lighting |
| 65536 | `goldenRim` | Surface-coded building bases | Golden-hour rim eligibility |
| 131072 | `reliefMaterial` | Frontier terrain | Analytic ground relief |
| 262144 | `surfacePage` | `registerSurface` | WGSL `RECORD_FLAG_SURFACE_DEPTH` enables registered page lookup |
| 524288 | `mirrorSource` | Harbor mirror candidates | Planar water admission |
| 1048576 | `shaftReceiver` | Forge and Archive | Volumetric shaft receiver selection |
| 2097152 | `surfaceRelative` | Reserved by the packer | No active scene writer |

- **T1 mark records** (Wave 10 S5, WebGPU contract §7.4): `AttentionPlates
  .attentionMarkRecords(layout, { scale })` turns an attention layout's
  graphical pixels into prenormalized V9 records in the overlay's draw order —
  leaders, beacons, then per plate its rim, status cell, text cell and notch
  or edge arrow — at `scale` (the overlay's integer device scale) in backing
  pixels, all `screenSpace`. Fills sample one texel of a small ink atlas
  (`mark:inks`: plate outline, plate, the three status colours, the C4 peak
  cream); a beacon is two stamp records over the same origin, its silhouette
  in the outline ink and then only its colour pixels
  (`WorldLabelKit.outlinedMotifStamp` with a `transparent` outline), which
  together are exactly the stamp the overlay
  blits. `GpuWorldRenderer.render({ …, marks })` draws them after the
  composite, straight onto the presented frame (`MARK_FRAGMENT`: the texel,
  premultiplied, source-over), so no grade, fog, flash, bloom or particle
  touches them; `markRecords` / `markRoleRecords` report the frame's count.
  When every mark drew, the overlay prints only the ink
  (`drawAttentionPlates(ctx, layout, { inkOnly: true })` clears each graphic's
  footprint at the plates' slot, then draws the word, name and time), so the
  page is byte-identical to the overlay-only path. Canvas, a non-integer DPR
  or a GPU backing that is not the overlay's keep the overlay plates.
- **Roles** (Wave 10 plan items 10.2 / 10.3, M1; `DisplayColor.js`). Roles
  exist only on an HDR or P3 screen; the SDR path never reads or writes one.

  | Role | Pixels | Carried by | Staged by | Read by |
  | ---: | --- | --- | --- | --- |
  | 0 | every other pixel, every dark mark ink and the leader | — | — | the roles composite converts it to P3 numbers on a P3 screen; otherwise it keeps the SDR bytes |
  | 1 | building and prop emitters with an authored emissive sidecar, never a character | emission attachment alpha | scene and particle blend state (blend constant a = 1 for such a batch) | roles composite: emission alpha >= 0.5 and emission luma >= 0.10 |
  | 2 | action-needed mark status pixels; the C4 verified-success cream peak frame | mark record flag `actionMark` (512) | `AttentionPlates.attentionMarkRecords` / `inkMarkRecords` | the mark pass, after the composite |

  - *Role 2* rides a mark record's flags (`actionMark`): only the
    status-colour pixels — the plate status cell, the notch's status rows and
    each beacon's colour stamp. The rim, text cell, leader (its status-colour
    centre line included), the beacon's outline stamp and the edge arrow are
    role 0, so no gain ever lifts an ink or a leader. Role 2 never enters the
    scene MRT: the mark pass draws after the composite and its roles fragment
    (`markRolesFs`, WebGPU; `MARK_P3_FRAGMENT`, WebGL2 P3) applies the mark
    gain per record (`oetf(eotf(c) * markGain)` under HDR) and the P3 role
    chroma.
  - *The C4 verified-success peak frame* is role 2 for one art frame, the
    80 ms C4 peak phase (several display frames: 4–5 at 60 Hz, 9–10 at
    120 Hz; not one display frame) (10.2): the release crown's cream frame,
    its sloop's cream sail rim and, when the crown docks at the edge, the
    `RELEASE` plate's cream cell. On
    the resident path (an integer device scale, the overlay's backing size)
    `WorldFrameRenderer` arms the overlay (`EffectStamps.armPeakMarks`); the
    peak frame hands each whole-texel cream run to `peakMarkSink`, which
    clears it from the overlay and keeps its backing-px rect, and after the
    edge plates the rects become `mark:inks` peak-cream records
    (`AttentionPlates.inkMarkRecords`, `screenSpace | actionMark`) drawn in a
    late mark pass on the same presented frame (`drawLateMarks`, both
    backends), followed by the frame's T1 mark records again so the plates
    stay above the moment as the overlay stacks them. Overlay content drawn
    after the moment stays on top; what it drew before is cleared exactly
    where the cream covered it, so the SDR page is byte-identical to the
    overlay-only path. A transform off the whole-pixel grid, the Canvas
    renderer, follow frames, residues and every other moment's cream stay on
    the overlay; a late pass that draws fewer records than it was given
    repaints the cream on the overlay. `lateMarkRecords` /
    `lateMarkRoleRecords` report the frame's late pass.
  - *Role 1* rides the emission attachment's alpha. It is staged through the
    blend state, not the fragment: on an HDR/P3 screen the scene and particle
    pipelines take the role variants (`GpuWgpuPipelines.BLEND_NORMAL_ROLE` /
    `BLEND_ADD_ROLE`: colour exactly as Stage A, alpha `src.a × constant +
    dst.a × (1 − src.a)`, additive batches never change it) and the pass's
    blend constant is 1 for a batch with an authored emissive sidecar whose
    records carry no owner slot (a building or prop, never a character), 0
    otherwise, so a covering fragment writes its batch's role and the
    emission colour is untouched (bloom reads the same bytes). The emission
    target is `rgba16float` only while HDR presents (8-bit otherwise). The
    roles composite (`compositeRolesFs`) treats a pixel as role 1 when its
    emission alpha is ≥ 0.5 and its emission luma reaches the first course
    (0.10). WebGL2's P3 twin reads the same channel: on a P3 screen its
    scene pass writes the emission MRT every frame (bloom or not) and
    stages the role in attachment 1's alpha with `OES_draw_buffers_indexed`
    (`blendFuncSeparateiOES(1, ONE, ONE_MINUS_SRC_ALPHA, CONSTANT_ALPHA,
    ONE_MINUS_SRC_ALPHA)`, additive `ZERO, ONE` for alpha; `blendColor` alpha
    = the batch role); without the extension no WebGL2 pixel is role 1.
  - *Gains* (`DisplayColor.hdrGainTable`): emitter courses at emission luma
    0.10 / 0.30 / 0.55 gain 1 + (peak − 1) × 0.35 / 0.65 / 1.0 (peak 1.5
    subtle, 2.0 full) while the lamps are lit (`settling` lamp course);
    marks gain peak + `HDR_MARKS_ABOVE_EMITTER` (0.5): 2.0 subtle, 2.5 full.
    An emitter pixel's gain stops where its linear luminance (in the canvas's
    own primaries) would pass `emitterCap` — the NEEDS YOU hue
    (`HDR_CAP_MARK_HUE`, `#e8d44d`) at the mark gain less
    `HDR_EMITTER_CAP_MARGIN` (0.02): 1.276 subtle, 1.599 full, the frame
    uniform `hdrEmitterCap` — so no emitter outshines the primary action
    mark; the cap is at least SDR white, so the gain never falls below 1.
    It is a per-mode constant, whatever marks are on screen. The absolute
    ordering holds against the NEEDS YOU hue; darker marks (the error red,
    the limit violet) keep only the gain ordering, since outranking a white
    flame core in light would dim the core below its SDR value.
    Under HDR bloom runs at half strength alongside the role gain, and every non-role pixel holds the 8-bit value
    the SDR canvas would store.
  - *P3*: every pixel becomes Display P3 numbers for the same colour; role
    pixels gain OKLab chroma ×1.22 at their own OKLab lightness and hue,
    bisected back inside the P3 gamut. The overlay's reserved-hue inks
    (`config/p3Variants.js`) are generated by the same mapping
    (`DisplayColor.p3RoleInk`), so a hue drawn as a GPU mark and as an
    overlay or Canvas ink lands on the same P3 colour (within 1 LSB).
- **Albedo page** (B.1b, `GpuAlbedoPage.js`, unit 14): one `TEXTURE_2D_ARRAY`
  of 1024² RGBA8 layers (at most 6; 3 at dense-100) holding the sources of
  sidecar-less records (`gpuRecordPageable`: no material, emissive or occluder
  source, no sidecar key, not screen-space nor `pageable: false` — the
  world-px field layers: ground haze, fog, `ground:semantics` — a whole-source rect of a source at
  most 1022 px a side): tree lean frames, tree and building ground casts, agent
  ground stamps (contact shadows and rings), static prop caches,
  and the agent frame atlas while it has no channel atlas. loc3.x carries the
  record's layer (0 for every unpaged record; its only earlier reader, the
  screen occlusion pass, was deleted by 2.2) and its uv rect addresses its
  shelf-packed slot (2 px transparent gutter right and below). Paged records
  batch by page, so consecutive trees, casts, stamps, props and bodies share
  one draw; records with sidecars keep their own 2D textures and break on
  texture as before. Each slot uploads through a scratch 2D texture and a GPU
  copy (`copyTexSubImage3D`), so its texels equal the 2D path's byte for byte
  (a direct canvas `texSubImage3D` un-premultiplies differently). A frame whose
  sources do not fit repacks the page once (reallocated at the layer count its
  live set needs at ≤ 60 % fill, slots dropped, the frame batched again); a
  90-frame cooldown keeps an over-full page on the 2D path instead of
  thrashing. Every albedo read in `SCENE_FRAGMENT` goes through
  `albedoTexture(uv)`, `albedoTexel(ivec2)` and `albedoSize()`; a texel clamp
  is always the record rect (`v_uvClamp`), never the texture size.
- **Point casts.** `AgentGroundMarks.js` uses a separate 32-slot canvas pool.
  Each `pc-slot:` key is non-pageable and advances its revision on repaint.
  A slot used earlier in this frame stays intact. `RakingLight.js` indexes
  light reach in 128 px cells before choosing a source for a body.
- **Painter depth** (0.6): `depthKey = round((clamp(sortY) + 2048) x 8)`, i.e.
  sortY clamped to [-2048, 6143.875] at 1/8 world px, exactly the 65,536 steps of
  the `DEPTH_COMPONENT16` attachment (`gpuDepthKey`). Shaders write
  `depth = 1 - key / 65535`; key 0 is the cleared far plane. `writesDepth` is the
  writer's per-kind opt-in (buildings, props, bodies via
  `GpuSceneBuilder.stampPainterDepth`); soft alpha (< 1, e.g. departed bodies at
  0.58, archive fades) and additive blending never write; terrain, haze, ground
  and cue records never write. `writesDepth` joins the batch key.
- **Receiver fields** (V5, read by the 2.1 light loop): `footY` defaults to the
  painter sortY, `-1` = ground self (terrain, casts, marks, cues face up at
  their own point); props and bodies set their own ground line. Landmarks set
  `frontCornerX/Y` to their footprint's front corner: a pixel above the front
  edges is a wall facing its side's face (±0.7071, 0.7071), a pixel in front
  of them an apron lit as ground, unless flag 16 supplies the authored surface
  code. A body (`ownerSlot` > 0) keeps `frontCornerY -1` and carries its
  vertical axis in `frontCornerX` (the lamp-side fill wraps round it).
  `landmarkId` = `GPU_LANDMARK_IDS` (command 1 … portal 9, 0 = none, never
  reordered; 2.2's footprint G uses the same ids, and the march never blocks
  on the receiver's or the light's own landmark); `ownerSlot` 0 = none, else
  `LightSourceRegistry.ownerSlotFor(agentId)`, the integer an attention light
  compares (2.5).
- **Shader-derived**: `originFrac = fract(rect.xy)` for sprite records (0 for
  ground-self and screen-space records): pool courses quantize from the
  record's own texel grid, so a body on the backing-pixel grid lights in whole
  k x k blocks. The record-rect clamp keeps every sample inside the record's
  source rect, inset half a texel but never past its centre.
- Every writer supplies these defaults: `normalizeGpuRecord`
  (`assignGpuRecordV9Fields`) for ordinary records, and the literal pool in
  `GroundCueRecords` for `prenormalized` cues.

**Scene programs and sampler units.** WebGL2 and WebGPU specialize the
scene fragment shader for `terrain:static` and for all other records.
The generic shader remains available for attribution and WebGL2 link
fallback. Each GL program receives its own uniform locations and the same
fixed sampler assignments from `SCENE_SAMPLER_UNITS`.

For A/B checks, set `globalThis.__cvSceneOptions` before module loading.
The six independent switches default to true. Set `terrainMask` to false
to run every terrain ray, `semanticRects` to false for full semantic quads,
`receiverLights` to false for the unpacked union walk with eager ground
relief and original distance tests, or `specialize` to false for generic
shading. Set `unslicedBuildings` to false for 16 px building columns on every
backend, or `batchMerge` to false for painter-order batches; these two also
read `?unslicedBuildings=0` and `?batchMerge=0`. Reload between configurations
so the CPU and GPU layouts agree.

**Whole buildings and batch merging.** While a WebGPU frame tests per-pixel
surface depth (`GpuWorldRendererWebGPU.surfaceDepthReady`), a landmark with a
surface page emits one record per layer at its first sorted column. Its parts
stay sliced, because each slice lights from its own column's foot. `render`
returns false if such records reach a frame without surface depth. The
drawables stay 16 px columns, so Canvas, WebGL2 and hit tests are unchanged.
On both GPU backends a record that would open a batch may join one of the
last 32 when their batch keys match and it clears every batch it crosses by
2 px. Ground, blended, reflected, cue and unbounded records never move and
stop the search.

The 40×40 plane texture carries a 16×16 occupancy mask. Each bit covers
every cell reachable from its flat anchors over the registry height range.
Only an empty in-map bin can skip the ray loop. Outside anchors still test
boundary walls. WebGL2 reads `u_terrainMask[2]` as two signed integer
vectors and converts each word to unsigned before testing its bit.

| Unit | Uniform | Content | Format | Reader |
| ---: | --- | --- | --- | --- |
| 0 | `u_albedo` | an unpaged batch's albedo | RGBA8 | every unpaged record |
| 1 | `u_materialMap` | material sidecar, or the B.2 packed geometry map (flag 32) | RGBA8 | material class; packed geometry |
| 2 | `u_shadeField` | SD-2 sun shade field (`ShadeField.js` `field.texels`, 1408x1536, 2x1 world px a texel, `texelFetch`): R shade ceiling (2 world px a unit), G ground coverage, B the trees' canopy coverage, A the massing's verdict at the drawn position (`SHADE_SURFACE` x 32). 8,650,752 B, uploaded once per built field (`field:shade`: about every 5 minutes of daylight); the 1x1 stand-in and `u_shadeRect` 0 while `sd2` is 0, at MINIMAL, with no sun up or before the first build lands | RGBA8 | `sunShadeStep` on sprite records (the unit 2.2's deleted screen occlusion target left free) |
| 3 | `u_emissiveMap` | emissive sidecar | RGBA8 | authored emission (RGB hue, A contribution) |
| 4 | `u_occluderMap` | occluder companion | RGBA8 | elevation; 2.3 surface code |
| 5 | `u_paletteLut` | `AgentLayerRecords.agentPaletteLut`, one `64×1024` table (`PALETTE_LUT_WIDTH` x `PALETTE_LUT_HEIGHT`, uploaded as `lut:palette-ramp`): rows 0-2 the palette-ramp LUT, 11 material classes x 3 courses (`roster-palettes.json` `firelight`); rows 4-1023 one villager palette identity each (texels 1-31 robe colours by recolour code, 32-34 the model's trim anchors, 35 the resolved trim) | RGBA8 | 3.5 ramp records, rows 0-2 (`paletteRamp`: the Command gate; with look `nl1` > 0 also `GpuSceneBuilder.RAMP_LANDMARKS`, today the Forge, Tavern, Taskboard and Lighthouse, on the tuned landing `u_firelight.y`, which never touches Command; gated by `u_hasPaletteLut`); Wave 0 `recolorIndex` body records, their own row (loc3.z): the 6-bit `recolorCode` authored in `sheet.material.png` G (low 6 bits) and carried in the packed geometry's B bits 1..6 (bit 0 the geometry-presence bit) |
| 6 | `u_footprint` | footprint height (R, world px) + landmark id (G) (`FootprintField.js`, 704x384, 4 world px/texel) | RG8 | 2.2 light loop: the footprint march |
| 7 | `u_cycleOffset` | 3.1 water cycle offset per coast cell | R8 | water crests and the near-shore cycle |
| 8 | `u_coastField` | 3.6 coast field: R signed distance, G `COAST_FIELD_FLAGS`; BA 3.7 mirror stops | RGBA8 | swash, reflection ripple, the open-sea shelf, 2.9 water columns; `reflect` and `groundCast` records |
| 9 | `u_lightData` | light records, 256 x 4 (`highp sampler2D`, `texelFetch`) | RGBA32F | 2.4 light loop: admitted light i is column i; row 0 (foot x, foot y, ground radius, intensity) world px, row 1 (emitter height, face normal nx, ng, role code 0 point / 1 aperture / 2 fixture / 3 attention), row 2 (shader rgb, envelope share), row 3 (owner slot, landmark id, `LIGHT_RECORD_FLAGS` bits 0..7 + 12-bit fire-breath step in bits 8..19 when `< 1`, column reach). 16 KiB, uploaded only on change |
| 10 | `u_lightTiles` | light tile index (`highp usampler2D`), tilesX*25 x tilesY | R16UI | Each 64×64 backing-pixel tile starts at (tx×25, ty). Word 0 holds the union count (up to 24). Words 1–12 pack two global indices each in admission order, low byte first. Words 13–14, 15–16 and 17–18 hold the ground, upright and water masks, low word first. Bits address union positions. Flat ground (13) and water (17) walk their mask without reading word 0. Upright and raised receivers walk the union pairs in order and reject water-only lights by flag, so no shader reads words 15–16. Words 19–24 are zero. The flat walk binds a 1×1 zero texture. 84,700 B at 4880×1392 |
| 11 | `u_puddleMask` | 5.2 puddle site mask (GroundBake); with GW-1 / GW-2 on, the ground weather field (`GroundWeatherField.js`, its A the same puddle byte) | R8, or RGBA8 while `u_groundWeather.z` = 1 | puddle courses on the terrain batch, while C-W2 holds puddles; GW-1 wet step and sheen on the terrain, GW-2 lamp mirrors on flat ground |
| 12 | `u_cloudTile` | cloud-course noise tile, 256² | RGBA8 (linear) | 1.4 cloud courses + 1.6 aerial haze, per record; 3.4 sunlit course on in-map open water |
| 13 | `u_seaGust` | C-W3 sea gust field (the composite's own field, one upload per frame) | R8 (linear) | 3.4 cat's paws on in-map open water |
| 14 | `u_albedoPage` | albedo page (`highp sampler2DArray`, also read by the vertex stage for the rect clamp) | RGBA8 `TEXTURE_2D_ARRAY` | B.1b: every paged record, layer at loc3.x |

The other WebGL2 programs:

| Program | Units |
| --- | --- |
| Particle (`PARTICLE_FRAGMENT`, `PARTICLE_SAMPLER_UNITS`) | 0 `u_motifs`: event-shape motif masks (R8); 1 `u_cloudTile`: cloud-course noise tile |
| Bloom (`BLOOM_FRAGMENT`, two passes) | 0 `u_input`: the scene's emission attachment (pass 1), then the bloomA target (pass 2) |
| Composite (`COMPOSITE_FRAGMENT`, `COMPOSITE_SAMPLER_UNITS`) | 0 `u_scene`: scene colour; 1 `u_bloom`: bloomB; 2 `u_cloudTile`; 3 `u_seaGust` (the open sea's clouds, sunlit course and cat's paws on the world grid; the squall is uniforms only) |
| Composite, P3 twin (`COMPOSITE_P3_FRAGMENT`) | the composite's units, plus 4 `u_emission` (`P3_EMISSION_UNIT`): the emission attachment, for role 1 |
| Mark (`MARK_FRAGMENT`; P3 twin `MARK_P3_FRAGMENT`) | 0 `u_albedo`: the mark batch's texture (`mark:inks` or a beacon stamp); 14 `u_albedoPage`: declared by the shared vertex stage, kept on unit 14 so two sampler types never share a unit |
| Debug load (`DEBUG_LOAD_FRAGMENT`) | 0 `u_scene`: the scene colour target the composite left bound |

The scene pass rebinds every unit it reads each frame. `uploadTypedTexture` restores the
active unit's binding, so an upload never blanks a sampler a caller already
bound. The specialized terrain and sprite programs, and the generic
`SCENE_FRAGMENT` behind them, share this one unit table: sprite records read
the coast field too (`reflect`, `groundCast`). `_stageGlUniforms` resolves the
frame uniforms once by name into a shared `GlFrameCommands`
(`_sharedUniforms`) and uploads them to each program's own locations, so the
split needs no uniform buffer and never evaluates the grade twice. Admission
(`GpuWorldPolicy.binGpuLights`) bins every light's conservative reach rect
(`lightReachRect`) into the tiles before either walk, so the clustered and the
flat walk light the identical set of pixels.

**Typed uploads**: `GpuWorldRenderer.uploadTypedTexture(key, { width, height,
format, data, revision })` takes `r8`/`rg8`/`rgba8` (`Uint8Array`), `r16ui`
(`Uint16Array`, read through `usampler2D`) and `rgba32f` (`Float32Array`) with
`UNPACK_ALIGNMENT 1`, nearest sampling and `texelFetch`; it re-uploads only on
a revision or size change (`texSubImage2D` when the size holds). The frame
fields' bytes and revisions (light records and tile index, sea gust, footprint,
puddle mask) come from `gpu/GpuFrameState.js` (below). Every cache
entry counts its actual bytes (`width × height × bytesPerTexel`).

**Residency.** `gpu/GpuWorldRendererShared.js` budgets 256 MiB on
unconstrained desktop WebGPU and 160 MiB on WebGL2, mobile or constrained
WebGPU. Fallback adapters and limits below 8192 for `maxTextureDimension2D`
or 256 MiB for `maxBufferSize` count as constrained. The cache also trims
above 768 texture keys. Its byte ceiling reserves 557,056 bytes for the 64×1024
RGBA8 palette LUT and two 256×144 RGBA8 fields. `worldMemoryBudgets` takes the smaller of that
ceiling and the remaining budget after other textures and non-texture
allocations, floored at zero. Desktop WebGPU trims to that target after two
consecutive over-budget frames or immediately above 120% of target. The absolute
ceiling and key limit still apply during grace. Other paths trim immediately.

**Frame state** (`gpu/GpuFrameState.js`, pure: no GL, no DOM): every
per-frame value a world backend uploads is resolved there once from the feed,
the camera and the ladder level, and both backends only upload what it
returns. `resolveCamera(camera, scale, out)` → `{ xy, scale }` (backing px =
(world + xy) x scale, doubles); `resolveFatPixels(camera, override)`;
`resolveFrameGrade(feed)`; `resolveWeatherUniform(feed, level)` (`u_weather`
with the `weather-amplitude` shear); `resolveOccluderChannel(feed)`;
`resolveWaterFx(feed, camera, level, grade, moonFill, width, out)` →
`{ fx, glint, stops, starlight }` (night/star/weather/moon density, zero at
MINIMAL; `FrameUniforms.starlight` is appended after `cloudLone`);
`resolveAtmosphereCourses(level, camera, feed, grade,
out)` → `{ cloud, thresholds, haze, sunlit, courses, aerialHaze }`;
`resolveSeaWeather(level, camera, feed, { courses, width, height }, out)` →
`{ sunlit, gust }` (gust = `resolveSeaGustRect`'s R8 field `{ data, width,
height, rect, revision }` or null); `resolveLights(feed, camera, level, { width,
height, view, clusterOverride, state })` → the light records, `count`,
`tiles` (null unless clustered), `tilesX`/`tilesY`, `clusters`, `admission`
(`getDiagnostics().lightAdmission`), `wetReflectionCount`, `footprint`,
`marchSteps`, `localLightPhase` and the record/tile revisions;
`resolvePuddles(feed, out, level)` → `{ mask, rect, puddles, sky, ground, format, textureKey, revision, groundWeather }` (GW-1 / GW-2: `mask` is the ground weather field, `format` `rgba8`, while `resolveGroundWeather` binds it);
`resolvePaletteLut(level, feed)` → the 11x3 ramp source or null. The `create*`
factories build the per-backend scratch the resolvers fill in place;
`scripts/tests/gpu-frame-state.test.mjs` pins each resolver to the values the
renderer computed inline before the extraction.

**Patch uploads** (record `textureUpdates`, `materialTextureUpdates`,
`emissiveTextureUpdates`): each entry `{ x, y, width, height, source }`
`texSubImage2D`s a source of exactly that size, or with `sx, sy` set, the
`width x height` rect at `(sx, sy)` of a larger source (`UNPACK_ROW_LENGTH` /
`SKIP_PIXELS` / `SKIP_ROWS`, reset after). Patches apply only when the
revision moved and the texture's source and size are unchanged; anything else
uploads whole. For `ground:semantics`, `WorldFrameRenderer.js` clears the
previous painted rectangles while size and transform hold. It coalesces
old ink, new ink and outstanding erasures from skipped submissions, joining
rectangles within 12 px and keeping distant patches disjoint. More than
16 rectangles or at least 75% coverage triggers a full update. Partial
uploads carry the base revision they require. The scene draws only current
painted rectangles in one contiguous batch. The first record uploads the
full set of changes for the shared backing texture. Empty paint emits no
record and missing bounds use a full quad. A scaled FX view (`fxView`) also
uses the full quad: at even zooms its pixel centres can land exactly on cue
texel edges, where a crop's interpolated UV may pick the other neighbour.
Native centres never meet an edge.

**GPU-resident sources** (B.2): `{ width, height, gpuResident: true }` resolves
only to a live texture of the same key, revision and size
(`hasResidentTexture(key, revision)`), so a CPU canvas can be released after
its upload; the terrain bake uses it and re-bakes when the texture is gone.

**Occluder channel contract** (V9; 2.3 and B.2 share it). One layout, read
three ways; the record's flags choose the reading:

| Channel | Ordinary record (no flag 16 or 32) | Landmark, flag 16 `surfaceCode` (2.3) | Body, flag 32 `packedGeometry` (B.2: the **material** map, not the occluder) |
| --- | --- | --- | --- |
| R | authored fog elevation, 0-1; replaces loc2.z where A > 0 | true height above the landmark's visual base line, `min(255, round(h))` world px; fog lifts off it over 128 world px (`min(1, R x 255 / 128)`); the receiver's ground point is R px straight below the texel | material id (**255 = no material**, record default) |
| G | occlusion strength (`alpha x occluder.strength`) | the same | occluder height, read as the elevation |
| B | 0 | surface code `face x 64 + min(63, round(h / 4))`: face 0 up/apron, 1 left wall (SW-facing), 2 right wall (SE-facing), 3 roof | occlusion strength, read only as presence (**0 = no geometry**, record defaults; an authored 0 packs as 1/255); on a Wave 0 layered body sheet (`modelLayerSheet`, flag 16384 `recolorIndex`) instead `recolorCode << 1 \| presence`: bits 1..6 the material G code, bit 0 the geometry presence |
| A | albedo alpha: presence | the same | 255 wherever material or geometry is present |

- The surface code's readers take only the face class, `B >> 6`; the low six
  bits (`h / 4`) are inverted by the bake's `decodeSurface` alone, and R is
  the height every reader uses. They are: the scene fragment (`SCENE_FRAGMENT`,
  `wgsl/scene.js`: face 1/2 is a wall receiver facing (∓0.7071, 0.7071), face 0
  faces up at its own height (apron, deck, stair), face 3 is roof and takes no
  local light); `BuildingSprite._surfaceCodeAt`
  (`{ height: R, face: B >> 6 }`), through which `_lightFootFor` stands a light
  source on a wall on its wall base as an `aperture` and one on steps or a
  deck as a `fixture`, for both backends; `RoofWeather.roofWeatherMap` (face 3,
  below); and `CanvasPoolMask`, whose Canvas pool mask lands pools on a
  landmark's face-0 texels and cuts every other face. B is 0 on every record
  without flag 16.
- Procedural props may carry the same surface channel: a `StaticPropSprite`
  with `channels.occluder` paints it beside its cached albedo (same size and
  transform) and `GpuSceneBuilder.recordForProp` binds it as the record's
  occluder with flag 16. The village wall (`VillageWall.rasterWallRun`) does:
  R = texel height above its base line, B = face 1 on its SW face and pier
  fronts, 2 on SE faces, 0 on the walk, merlon and ledge tops, so a lamp
  pool lands on the stone by its own base line. `channels.emissive` is bound
  the same way (the wall lanterns' lit glass at A 144; street `prop.lantern` uses an authored 4×5 `ART_RAMPS.emissive` head at A 200 per NE v0.67.1 E).
- **Sun shade field** (SD-2, look `sd2`; `ShadeField.js`, read by
  `gpu/SunShade.js` on unit 2 / binding 17). The face class has one more
  reader by day: `sunShadeStep` steps a sprite fragment by its face and the
  field's four bytes (R shade ceiling, G ground coverage, B canopy coverage,
  A the massing's verdict at the drawn position: nothing, or a wall or a top
  that is lit, in cast shade or turned from the sun). The verdict is computed
  when the field is built, from `config/landmarkMassing.js` itself (true roof
  heights and wall normals from the solids, so it cannot drift from them; no
  baked sidecar). Only cast shade is stepped: a turned verdict takes nothing,
  and face 2 (turned all day) is left without a read. Face 1, face 3 and a
  raised face 0 take the verdict; a ground-level face 0 takes the ground's
  own Bayer rule (G), so an apron joins the SD-1 layer around it. Where raised
  ground is drawn (a terrace, its steps, its cliff), G answers for that deck at
  its own height, not for the ground it hides. A landmark
  part drawn over its base (`BuildingSprite.partChannelsFor`: a door, a
  cycled strip) carries the base's surface code and is read the same way
  although its record has no flag 16; an added part (a lamp, a pennant, the
  bell banner) is never stepped, and a `sunSelf` prop takes the verdict
  alone. A body or prop reads R at its foot and at its own
  height above it (B too for a body, where the sun's ray through the texel
  meets the ground), unless the massing draws a top or a sunward wall under
  its feet: then it stands on that mass and takes its verdict. A record
  flagged `shadeExempt` (attention) reads nothing.
- G has no GPU reader: the screen occlusion pass that read it was deleted by
  2.2 (the footprint field on unit 6 replaced it), and the record's own
  `occluder` strength is normalized but never staged (loc3.x carries the page
  layer). The bakes still write G and the packer keeps it, as B, for presence.
- The packed map is read as `geometry = vec4(G, B, 0, 1)`, and the occluder
  companion at all, only while `GpuFrameState.resolveOccluderChannel` holds
  (the local-light phase is up, fog reads elevation, or, SD-2, the sun shade
  field is bound and reads each texel's face by day); otherwise the
  occluder uploads are skipped and `u_packedGeometry` is off. A source that
  carries 2.3 surface codes keeps the separate occluder companion, so the two
  B channels never collide.
- **Deviation from plan B.2 (world-pilot stays unpacked).** B.2 asked for the
  world-pilot channel atlases to be packed like the agent atlas. They are not:
  `world-pilot` holds all nine landmarks, whose occluder page carries 2.3
  surface codes in B, so it keeps four separate 2048 × 1056 RGBA8 pages for albedo,
  material, emissive and occluder (8.25 MiB per GPU texture, 33 MiB total).
- B.2 memory rules (agents): `packGeometryPixels` (`GpuSceneBuilder.js`)
  packs one canvas per material + occluder sidecar pair
  (`AgentSprite` packed-geometry cache, 16 M px; a frame crop packs inline, a
  sheet-size pair inline at most once per 32 ms, else as a derived-art queue
  job); the agent atlas keeps two channel canvases (packed
  geometry, emissive) beside the albedo, and a body whose emissive companion
  is entirely transparent passes none (a zero emissive map shades exactly like
  none). Equipped Codex sheets re-lay the albedo only: the frame record's
  `channelRect` draws the unpadded sidecar cell at the pad offset of the padded
  slot, so no padded sidecar copies exist.
- B.2 release and backing rules (agents): an equipped albedo that only crowd
  (0.5x LOD) bodies sample is released once its LOD sheet is baked and no 1:1
  body has used it for 3 s; the cache entry keeps the LOD sheet. A 1:1 body
  that needs it again recomposes it (composition is deterministic, so the
  pixels are identical): at most one compose per animation frame, inline for
  a selected, hovered or action-needed body and otherwise from the derived-art
  queue, with the body on its LOD sheet until its turn, drawn at its own 1:1
  size (each LOD texel two world texels), so it never changes size. The composed and LOD
  sheets, the three agent atlases and the dashboard avatars are CPU-backed
  (`willReadFrequently`): their sources are CPU canvases, and a GPU-backed
  destination made Chrome keep a GPU copy of every whole source sheet it drew.
- Derived-art queue (`AssetManager.createDerivedArtQueue`): every idle tick
  runs its first live job; a tick forced by the idle timeout (`didTimeout`,
  `timeRemaining()` 0) runs exactly that one, a real idle period keeps going
  until the 2 ms slice or the deadline ends.

**WebGPU backend** (Wave 10, 10.1; the Chromium default since Stage B,
`?renderer=webgpu` forces it; `gpu/GpuWorldRendererWebGPU.js`, `gpu/wgpu/`,
`gpu/wgsl/`). It consumes this contract unchanged:

- Records: every batch stages the full 72-byte record
  (`stageGpuRecords(batches, staging, { fullTail: true })`) into one storage
  buffer read in the vertex stage as `array<RecordInstance>` of scalar lanes
  (`wgsl/common.js`, built from `RECORD_LAYOUT`: `loc0x..loc2w` f32, then
  `loc3xy`, `loc3zw`, `loc4xy`, `loc4zw`, `loc5xy`, `loc6xy` u32 with the first
  uint16 in the low half; `recordLoc0..6()` return what the GL attributes read).
  A batch draws its own slice with `firstInstance = instanceOffset / 72`
  (WebGPU's `instance_index` includes it), so the head-only default tail is a WebGL2
  detail. A compute probe on every new device reads the lanes back through the
  shader's own storage layout and calls `assertRecordStride` (72, never 80).
- Samplers become named bindings (no sampler arrays; *WebGPU bind groups*
  below). Both albedo bindings always exist; the inactive one is a 1×1
  stand-in, as the page's is on unit 14. Every scene read is explicit LOD 0
  on both sides, GLSL `textureLod(…, 0.0)` and WGSL
  `textureSampleLevel(…, 0.0)`, with the same filter. GLSL ES 3.00 leaves
  implicit derivatives undefined after a `discard` and in non-uniform
  control flow, and an implicit-LOD albedo read made WebGL2 draw one frozen
  frame differently on every render (VQ-6). Every `texelFetch` is a
  `textureLoad`, except the light records: the floats WebGL2 uploads as its
  256×4 RGBA32F record texture sit verbatim in a read-only storage buffer. The
  light walk reads them per light per pixel, and the buffer load costs
  measurably less than the texture fetch (Stage B gpu-burst); the tile index
  stays an R16UI texture (a buffer read measured slower there).
- Uploads: the same bytes as WebGL2. Typed fields (`uploadTypedTexture`: r8,
  rg8, r16ui, rgba32f, rgba8) go through `queue.writeTexture` from the same
  arrays (tight rows; only buffer copies need the 256-byte pitch). Canvas and
  image sources, their sub-rect patches and albedo-page slots go through
  `copyExternalImageToTexture` with `premultipliedAlpha: false, flipY: false`,
  measured byte-identical to `texImage2D` with `UNPACK_PREMULTIPLY_ALPHA_WEBGL
  false` at every alpha 0–255,
  so no atlas byte changes for the port. The texture cache keeps each entry's
  source beside its GPU handle, so a device rebuild re-uploads from source; a
  B.2 GPU-resident stand-in reports `hasResidentTexture` false after a loss and
  its owner re-bakes, exactly as after a WebGL context loss.
- The shared numbers are generated, never copied: `GRADE_WGSL`
  (`wgsl/grade.js`) interpolates `GpuWorldPolicy.GRADE_CONSTANTS` through the
  same formatter as `GRADE_GLSL`, and every twin include interpolates the JS
  constants its GLSL twin does.

**WebGPU bind groups** (`wgsl/common.js` `FRAME_BINDING`, `BATCH_BINDING`,
`COMPOSITE_BINDING`; layouts in `wgpu/GpuWgpuPipelines.js`
`createWorldLayouts`; every entry is visible to the vertex and fragment
stages). Group 0 is rebound per frame, group 1 per batch:

| Group / binding | Name | Resource | Content |
| --- | --- | --- | --- |
| 0 / 0 | `frame` | uniform buffer | `FrameUniforms` (`GpuFrameState` values) |
| 0 / 1 | `cloudTile` | `texture_2d<f32>` | cloud-course noise tile, RGBA8 |
| 0 / 2 | `cloudSampler` | sampler | linear, repeat |
| 0 / 3 | `seaGust` | `texture_2d<f32>` | C-W3 gust field (R8), else a 1x1 stand-in |
| 0 / 4 | `seaGustSampler` | sampler | linear, clamp |
| 0 / 5 | `lightData` | **read-only storage buffer**, `array<vec4f>`, `LIGHT_RECORD_BUFFER_BYTES` = 256 x 4 x 16 B (16 KiB) | the WebGL2 light-record texels verbatim: light i, row r at `lightData[r * 256 + i]`; rewritten only when `recordsRevision` moves |
| 0 / 6 | `lightTiles` | `texture_2d<u32>` | light tile index, R16UI |
| 0 / 7 | `footprint` | `texture_2d<f32>` | footprint field, RG8 |
| 0 / 8 | `cycleOffset` | `texture_2d<f32>` | water cycle offset, R8 |
| 0 / 9 | `coastField` | `texture_2d<f32>` | coast field + mirror stops, RGBA8 |
| 0 / 10 | `puddleMask` | `texture_2d<f32>` | puddle mask, R8; the GW-1 / GW-2 ground weather field, RGBA8, while `frame.groundWeather.z` = 1 |
| 0 / 11 | `paletteLut` | `texture_2d<f32>` | 3.5 ramp LUT |
| 0 / 12 | `nearestSampler` | sampler | nearest, clamp |
| 0 / 15 | `motifs` | `texture_2d<f32>` | particle motif masks, R8, or a registered RGBA8 `surface-v1` page on SurfaceDepth |
| 0 / 16 | `linearSampler` | sampler | linear, clamp |
| 0 / 17 | `shadeField` | `texture_2d<f32>` | SD-2 sun shade field, RGBA8 (`textureLoad`; `frame.shadeRect` / `frame.shade`), else the 1x1 stand-in |
| 1 / 0 | `batch` | uniform buffer, dynamic offset (one 256-byte slot per batch) | `BatchUniforms` uses 112 bytes. The eight unsigned `terrainMask` words start at byte 80. |
| 1 / 1 | `recs` | read-only storage buffer, `array<RecordInstance>` | the frame's 72-byte records (the mark pass binds its own record buffer) |
| 1 / 2 | `albedo` | `texture_2d<f32>` | unpaged albedo, else a 1x1 stand-in |
| 1 / 3 | `albedoPage` | `texture_2d_array<f32>` | albedo page, else a 1x1 stand-in |
| 1 / 4 | `materialMap` | `texture_2d<f32>` | material sidecar or packed geometry |
| 1 / 5 | `emissiveMap` | `texture_2d<f32>` | emissive sidecar |
| 1 / 6 | `occluderMap` | `texture_2d<f32>` | occluder companion |
| 1 / 7 | `albedoSampler` | sampler | nearest, clamp |

| Pipeline | Groups |
| --- | --- |
| scene (`sceneVs` / `sceneFs`; add, depth, no-emission, cue and role variants) and marks (`markVs` with `markFs`, or `markRolesFs` on an HDR/P3 screen) | 0 frame, 1 batch |
| particles (`particleVs` / `particleFs`; instances from the `PARTICLE_VERTEX_LAYOUT` vertex buffer) | 0 frame |
| composite (`compositeFs`) | 0 frame; 1: 0 `sceneColor` (`textureLoad`), 1 `bloomColor` (group 0's `linearSampler`) |
| roles composite (`compositeRolesFs`, HDR/P3 only) | as the composite, plus 1 / 2 `sceneEmission`: the emission attachment (role 1) |
| bloom (`bloomVs` / `bloomFs`, two passes) | 0: 0 `bloomInput` (the emission attachment, then bloomA), 1 `bloomSampler` (nearest, then linear), 2 `bloom` params (uniform, 16 B at offsets 0 and 256) |
| debug load (`debugLoadFs`) | 0: 0 `loadScene` (scene colour), 1 `loadSampler` (nearest) |
| HDR readout (`hdrReadoutFs`, `layout: 'auto'`) | 0: 0 `presented` (the HDR canvas texture) |
| record-stride probe (compute, `probeRecordStride`) | 0: 0 `recs` (read-only storage), 1 `probe` (read-write storage) |

### Landmark surface channel (plan 2.3)

All nine landmarks ship a baked `base.occluder.png` and declare
`occluderSidecar: true` plus `surfaceCode: true` (the manifest flag that makes
`GpuSceneBuilder` set record flag 16). `node scripts/sprites/bake-surface-channel.mjs`
writes every texel from the albedo alpha and the landmark geometry, then
`npm run sprites:atlas-bake -- --atlas=world-pilot` copies the whole companion
pixel (B included) into the atlas occluder page; `--check` fails on a stale
sidecar, `--out=<dir>` writes previews.

- **R** = height above ground in world px (sprite px at scale 1), clamped 255.
  **G** = `alpha x occluder.strength`. **B** = `face x 64 + min(63, round(h / 4))`.
  **A** = albedo alpha. Decode: `face = B >> 6`, `h = (B & 63) x 4`.
- **Visual base**: each landmark's 2:1 front edges where its art meets the
  ground, in sprite px (`SURFACE_SPECS[type].base`; default the `BUILDING_DEFS`
  footprint projected through the anchor, which sits on the footprint
  centre). A wall texel's foot is the base edge under its column, so
  `h = footY(x) - y`; face 1 (SW-facing, on the left->bottom edge) left of
  the front corner, face 2 (SE-facing) right of it. Texels in front of the
  edge are apron (face 0, h 0). The Mine is a crag with no front corner: its
  spec sets `facets`, and each wall texel takes face 1 or 2 from the painted
  facet it lies on (`paintedShadeFacets`: majority of the blue-leaning shade
  slate in 7x7, patches under 80 px joined to their surroundings). Split at
  one column, the face grade drew a vertical seam down the rock at dawn and
  golden hour. Its heights are unchanged; `base.surface.png` derives from the
  face, so rebake it too (`bake-depth-channels.mjs --id=mine`).
- **Roofs** (face 3) are the landmark's slate colours (HSV hue 186-242,
  S >= 0.2); window glass lit in the emissive sidecar is never roof.
- **Authored regions** (polygons, first match wins) cover what the colour and
  base rules cannot see: stairs (face 0, height ramps), decks and piers (face
  0 at deck height, matched by plank colour with seams closed), set-back
  masses with their own front corner (towers, the Command drum and dome, the
  Forge chimney), and masses standing on a deck (`lift`). The Command dome's
  roof region matches only its slate and gold (`match`); the drum wall under
  the gold ring and the lantern's stone fall through to an `auto` region on
  the dome's corner and are walls (faces 1/2), as are three unlit slate-glass
  panes the emissive sidecar leaves dark. Per M5 the Harbor
  (water line; decks and piers at h 8, houses lifted 8), Lighthouse (stair,
  footing apron, bronze cap = roof) and Portal (stairs 0->23, dais flagstones at h 23, the
  arch and slabs lifted 23) are hand-authored.
- The 1-px outline and the deepest shadow texels (HSV value < 0.13) take the
  modal face and mean height of the non-ink texels in their 5x5 window, so an
  outline belongs to the surface it draws.
- The sprite audit (`npm run sprites:channels-validate`) fails a landmark
  without `occluderSidecar` + `surfaceCode`, and one whose occluder R or B is
  all zero.
- Face 3 has a second reader: roof weather (5.2 roofs, 6.6,
  `RoofWeather.js`). Snow, the wet-slate course and the eave drips lie only
  on face-3 texels whose albedo is roof material (slate, metal, or the ink
  between them — a mis-tagged wall stays bare), minus lit glass,
  fabric/rune/fire material and trim (metal on a slate roof, any other
  face-3 colour such as a painted cornice), and on silhouette
  caps; a landmark without the
  channel takes none. They draw as a patch record right after the landmark
  (after its glass patch, before its parts) that carries crops of the
  landmark's own material and occluder companions, so the patch shades as
  the slate under it (surface-coded, unlit by lamps). Re-baking the surface
  channel re-classes roof weather with it.

### Room masks (plan 6.3)

Buildings with an emissive sidecar and registry window or room rects ship
`base.rooms.png` beside `base.png` (manifest `roomsSidecar: true`; path via
`roomMaskPathForEntry`): R = room index 1..N on the room's glass, 0 = not a
room, G = B = 0, A = 255 on room texels. `node scripts/sprites/bake-room-masks.mjs`
(`--check` for staleness) closes the emissive alpha by one texel (the
validator's mullion bridge), splits it into 4-connected components and numbers
them by the registry under the glass-centre `windowRectBounds` convention:
`rooms.slots[k]` is room k + 1 where a building has room slots (Command,
Archive); otherwise every component under a `windowRects` entry is a room, in
first-reference order, and `ROOM_PANE_GROUPS` joins panes of one lamp split by
a post (the Task board lanterns). Emission that no rect names (fire mouths,
crystals, braziers, spare panes) is room 0 and stays on the building-level
gate. `npm run world:validate-buildings` checks every mask: each rect sits
>= 60 % on one room, room slots carry their own index, indices run 1..N with
every room named, and mask texels stay on the closed emissive glass.

## Grade, Light Pools, and Emission

The direct GPU renderer applies the time-of-day and weather grade (contract C2
of the aesthetic plan, `GradeEvaluator.evaluateGrade`, shader `GRADE_GLSL`) to
each albedo fragment in the scene pass, before the light loop. Local lights then
multiply the graded albedo in three stepped courses (rim, mid, core on each
light's own falloff; warm lights take the reserved emissive ramp), and authored
emission is added after both. Emissive pixels and lit pools are therefore exempt
from the night desaturation without a separate lit mask, and `fire` pixels keep
their authored colour at every hour. With `nightCarry = clamp((poolGain − 0.15)
/ 1.05, 0, 1)` (zero at the daytime `poolGain` 0.15, one at night 1.2), lit
authored emitters skip the grade toward `max(poolAlbedo, emissionColor ×
clamp(0.5 + 0.5 × emissive, 0, 1) × nightCarry)` so dark slate window glass
lands on its authored emissive hue at night instead of dulling to ochre, and the
emitter landing adds `emission × (0.42 + 0.20 × nightCarry)` before
hue-preserving channel normalisation (staying at `0.42` by day). The Canvas
fallback reproduces the same order with composite fills and `buildEmitterCut`
(`CanvasGrade.js`, using `contribution = 2a` without `max(1, contribution)` and
the same `nightCarry` lift). Emission sidecars are gated at runtime by
`NightOccupancyGate`, so a lit window means real work inside.
Status parts (the Command attention banner) are not light and take no
emission; from the blue hour on they paint the preimage
(`CanvasGrade.statusClothPreimage`) whose frame grade keeps their authored
hue and saturation at the graded value, so the needs-you yellow never turns
sage-grey at night (G7-1).

The offline analyzer (`npm run art:analyze`) treats pixels lit in an
`.emissive.png` sidecar, and `fire`/unlit/light layers, as allowed Tier-A
brightness; any other Tier-A pixel is reported as palette misuse.

## Frame Contracts

- Characters retain 8 directions (`s,se,e,ne,n,nw,w,sw`) and 10 rows: six
  `walk` frames followed by four `idle` frames. Atlas keys are
  `<id>/<animation>/<direction>/<frame>`.
- Terrain retains the 4x4 Wang layout. Keys are `<id>/wang/<mask>`.
- Building overlay layers use `<building-id>.<layer-name>`.
- Single sprites keep their stable manifest ID as the frame key.
- Metadata preserves source path/dimensions/hash, anchor, structure mask,
  material class, semantic tags, and deterministic pack order. It contains no
  timestamp, so unchanged inputs produce byte-stable JSON and PNGs.

## Action Strips (contract C2)

A character entry may declare one optional *action strip*: a separate PNG of
8 direction columns × N rows of the **same engine cell as the base sheet**
(92 px, same anchor and feet), holding authored poses the base sheet has no rows
for. The base sheet is never widened and never repurposed.

```yaml
actionStrip:
  path: characters/agent.claude.sonnet/actions.png   # sprites-root relative
  cell: 92
  groups:                                            # named, never identified by frame count
    read: { rows: [0, 3], hold: 3 }                  # hold = most legible static row
    wait: { rows: [4, 6], hold: 6, directions: [se, e, w, sw] }
    strike: { rows: [7, 12], hold: 12, contactFrame: 3, directions: [se, e, w, sw], contact: { e: [58, 44] } }
  grip: { hand: both, sheathe: true }                # right | left | both
  provenance: { characterId: <pixellab id>, animationGroupId: <id>, generationSize: 144 }
```

- Row ranges are inclusive, may not overlap, and must fall inside the PNG's real
  row count; `hold` must be a row of its own group. `provenance.generationSize`
  is the source rig's export canvas (16–256 px), which is what v3 animation is
  billed and assembled at — not the character entry's `generationSize` request.
- `SpriteSheet.resolveActionFrame(sheetMeta, group, direction, frame)` returns
  `{sx, sy, sw, sh}` or **null**; `frame` is group-relative and wraps, or the
  literal `'hold'`. `AssetManager.getActionStrip(id)` returns
  `{ image, meta, path, channels, generation }` or **null**. Null on either seam means the
  caller keeps its existing procedural overlay, so a strip-less character renders
  byte-identically.
- Strips load lazily per demanded character through the existing character-demand
  path, after the base sheet is already drawable, and are priced in
  `cacheStats()` (`actionStrips`, `actionStripPixels`) like every other decoded
  image. A malformed or mis-sized strip is recorded as an optional load miss and
  left unloaded.
- Companion channels are optional and follow the ordinary sidecar rules against
  the *strip* path (`actions.material.png` …), driven by the character entry's
  existing `materialSidecar`/`emissiveSidecar`/`occluderSidecar` declarations.
  `node scripts/sprites/author-roster-channels.mjs` authors sheet and strip
  companions from the same reviewed colour classification; a companion whose
  dimensions disagree with the strip is refused.
- Plan 7.3 groups: `wait` (3 rows, the held action-needed pose), `strike`
  (Edit/Write/apply_patch, 6), `tinker` (Bash/tests, 6) and `gaze` (lookups:
  WebFetch/WebSearch, Grep/Glob, Read; 4); 7.1 adds `sit` with `seatLine`.
  They author the work facings only and say so in `directions` (short keys);
  `resolveActionFrame` returns null for any other facing, so a body whose
  strip is due turns to the nearest authored facing first
  (`AgentMotionController._stripFacing`). `contactFrame` (group-relative) and `contact`
  (`{ <dir>: [x, y] }`, cell px, the contact frame's hand joint) are where the
  WorkDownbeat strikes. A work group animates only while RitualConductor has
  admitted a ritual of its tool class for that villager (`ritual.stripGroup`,
  `workStripGroup`: the tool class first, the building only for a tool with
  none), one cycle per gesture period with the contact frame on the beat; `wait`
  shows its held row. Every strip frame passes `scripts/sprites/feet-audit.mjs`
  (feet ±2 px of the V7 anchor, no new detached fragment, non-arm identity
  held, the wait hand ≥ 3 px above the head) before it ships. A wide-hat or
  hooded profile may hold the wait hand beside the head instead (Opus and its
  variant): the clearance check then fails by design and is reviewed by eye.
- Expression groups (hero pass, 2026-10-13): `think` (THINK: hand to chin, 3
  rows) and `celebrate` (CELEBRATE, a verified outcome: a raised fist, 3
  rows) on the work facings. `AgentSprite.actionStripGroup` asks for them from
  the resolved agent action like `read`; they play the two-frame read beat, and
  an authored `think` pose replaces the procedural thought chip (the release
  crown stays over a celebration). A profile or facing without the group keeps
  the procedural chip.
- Pose strips (7.1/7.3): `scripts/sprites/generate-pose-strip.mjs` stages
  skeleton-v3 candidates (idle row-6 first frame, arm joints only, feet,
  hips, head and prop hand verbatim; `--clip` packs several groups into one
  ≤ 15-frame job), `feet-audit.mjs --strip=…` reviews them, and
  `scripts/sprites/assemble-action-strip.mjs` is the single writer of
  `actions.png` (shipped groups kept, staged groups added in the order read,
  wait, sit, strike, tinker, gaze, run, then any other group by name) and
  prints the `actionStrip` record.
- Custom-animation stages: an animation already on the rig (MCP
  `animate_character`, e.g. `mode: pixminimax`, one job per facing) is staged
  with `scripts/sprites/stage-animation-strip.mjs --id=<id> --group=<name>
  --animation=<rig animation name> --frames=a,b,c [--directions=…] --seat`
  (`--seat` lands each frame's feet on the V7 anchor the way feet-audit
  measures them; a second run merges other facings into the same stage). The
  assembler records those facings under `provenance.animationStrips`.
  Pixminimax keeps a held staff or prop in hand far better than v3 on robed
  profiles (Opus read and wait), at 1 generation per facing.
- Production: `node scripts/sprites/generate-action-strip.mjs --ids=<id> --plan`
  quotes the live balance and per-direction generations; without `--plan` it
  requests one named v3 group at a time (Tier 1 allows 8 concurrent background
  jobs, and one 8-direction group fills them), assembles the strip, and records
  the manifest `actionStrip` block.

## Pilot

`world-pilot` contains all nine landmarks and their overlay layers, the lamp
and brazier props, three light overlays and two water transitions. Characters
use their standalone sheets and any authored companion channels.

## Tooling

```bash
# Review deterministic layout; writes nothing.
npm run sprites:atlas-plan -- --atlas=world-pilot

# Rebuild committed atlas channels and metadata from existing source PNGs.
npm run sprites:atlas-bake -- --atlas=world-pilot

# Validate schema, dimensions, anchors, hashes, alpha bounds, frame tags,
# matching rectangles, nearest gutters, and orphan/missing channels.
npm run sprites:channels-validate
npm run sprites:validate

# Produce output-only channel review sheets.
npm run sprites:channels-contact-sheet -- --atlas=world-pilot
```

Broad atlas membership is opt-in through the reviewed `atlases[].ids` list in
`manifest.yaml`. `atlas-bake` deliberately rejects an ad-hoc `--ids` override.

For a precise manual correction, paint explicit pixels or rectangles rather
than auto-thresholding luminance:

```bash
npm run sprites:sidecar-mask-fix -- \
  --id=building.command \
  --channel=emissive \
  --paint=rect:80:127:7:10:#ffd98aff \
  --dry-run
```

Remove `--dry-run` only after reviewing the target and then add the matching
`<channel>Sidecar: true` manifest opt-in.

Command's, Tavern's, Harbor's, and Watchtower's material sidecars (`mode: 'author'`), plus timber-channel upgrades on Forge and Mine (`mode: 'upgrade'`, preserving their existing `fire`, `glass-rune`, and `metal` channels), come from `node scripts/sprites/paint-facade-materials.mjs` (`--check` runs inside `npm run sprites:audit-refresh`): reviewed `FACADE_REGIONS` plus a hue rule inside them, never luminance. Command's arched gate leaves are timber and their straps, ring pulls and nails metal, as are the gilt crest over the gate and the two iron braziers, and its four crimson wall banners (cloth and gilt emblem) are fabric; the Tavern's oak arcade, bar, kegs, half-timbering and eave boards, the Harbor's crane timber, pier pilings, door, and half-timbering, the Watchtower keeper's cottage timber, and Forge/Mine timber trim take timber, while ashlar wall, plaster, slate and glass stay stone. No roof (surface face 3) texel takes fabric and no other class from the roof-snow exclusion set is painted, so roof weather is unchanged, and the firelight exclusions (`RAMP_LANDMARKS`) are untouched. The same script makes the restrained albedo ramp edits that let the materials read without the channel (Canvas, MINIMAL): reviewed source colours on those classes only, onto existing stops (`OAK_FROM`: the plum-shaded oak onto `ART_RAMPS.timber`, the warm oak kept across all six landmarks plus strips `command/gate.png`, `harbor/{crane,door}.png`, `forge/{bellows,billetRack}.png`, and `mine/sheave.png`; `IRON_FROM` with `retoneIron: true` on Command only — `retoneIron: false` outside Command — moving the gate straps, rings and braziers off ashlar mauve onto `slate` and their highlights onto `wetSlate[2]`, plus `command/gate.png` frame 0 restated from the base crop and the ajar/open frames inside the door's arch so `restIsBase` holds). An edit that would change the roof map (roof class, trim or snow-cap mask; `RoofWeather.roofWeatherMap` reads colour) is undone, so roof weather is exactly the pre-edit art's: 110 Tavern fascia texels keep their plum oak. Re-bake, validate, and inspect the channel contact sheet before committing a sidecar.
