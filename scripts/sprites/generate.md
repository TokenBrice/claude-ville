# ClaudeVille Sprite Asset Runbook

This runbook covers the current manifest-first sprite workflow for ClaudeVille. It replaces older fixed asset-count plans: always trust `claudeville/assets/sprites/manifest.yaml` over hardcoded IDs in old notes.

For tool selection, parameter enums, animation templates, async lifecycle, and pitfalls, see [`docs/pixellab-reference.md`](../../docs/pixellab-reference.md).

Run `npm run sprites:check-bakers` to verify the reviewed set of deterministic bakers and art passes against the shipped assets.

## Sources Of Truth

| File | Purpose |
| --- | --- |
| `claudeville/assets/sprites/manifest.yaml` | Canonical sprite IDs, prompts, tool names, sizes, anchors, building overlay layers, provenance, style anchor, asset version, and `manifest.palettes`. |
| `claudeville/assets/sprites/characters/anchors.json` | Hand-authored per-character `models[id].wristR` (Codex/Astra held weapons) and `waitGrip` anchors read by `CodexWeaponPose.js` and `GuildFurniture.js`. |
| `claudeville/src/presentation/character-mode/AssetManager.js` | Runtime path mapping, manifest flattening, building layer loading, cache busting, and placeholder fallback. |
| `claudeville/src/presentation/character-mode/SpriteSheet.js` | Character sheet layout contract. Current sheets are 8 columns by 10 rows of 92px cells. |
| `scripts/sprites/manifest-validator.mjs` | Manifest-to-PNG validation and character-sheet motion checks. |
| `docs/material-channel-contract.md` | Semantic drawable fields, material classes, sidecar paths, atlas metadata, and channel encodings. |
| `scripts/sprites/atlas-{plan,bake}.mjs` | Deterministic reviewed-ID atlas planning and committed channel bake. |
| `scripts/sprites/channel-{validate,contact-sheet}.mjs` | Sidecar/atlas validation and output-only channel review sheets. |

## Setup

Runtime does not need npm packages, but the sprite tools do:

```bash
npm install
```

PixelLab generation requires the MCP server and an API token:

```bash
claude mcp add --transport http pixellab https://api.pixellab.ai/mcp \
  --header "Authorization: Bearer YOUR_API_TOKEN"
claude mcp list
```

Expected: `pixellab` is connected. Codex mounts the same server from the project-scoped `.codex/config.toml`, reading the token from `PIXELLAB_TOKEN`. The REST scripts read `.dev.vars` instead (see below).

## Path Contract

Every generated PNG must land at the path implied by its manifest ID:

| ID prefix | Expected path |
| --- | --- |
| `agent.*` | `claudeville/assets/sprites/characters/<id>/sheet.png` |
| `equipment.*` | `claudeville/assets/sprites/equipment/<id>.png` |
| `overlay.*` | `claudeville/assets/sprites/overlays/<id>.png` |
| `building.*` | `claudeville/assets/sprites/buildings/<id>/base.png`, plus layer files (`<name>.png`) when `layers` are set |
| `prop.*` | `claudeville/assets/sprites/props/<id>.png` |
| `veg.*` | `claudeville/assets/sprites/vegetation/<id>.png` |
| `terrain.*` | `claudeville/assets/sprites/terrain/<id>/sheet.png` |
| `bridge.*`, `dock.*` | `claudeville/assets/sprites/bridges/<id>.png` |
| `atmosphere.*` | `claudeville/assets/sprites/atmosphere/<id>.png` |

If the runtime cannot load an image, `AssetManager` falls back to `assets/sprites/_placeholder/checker-64.png`. Checkerboard output in the browser usually means a manifest/path/PNG problem.

## Generation Rules

1. Read the current `style.anchor` from `manifest.yaml`.
2. For entries with `prompt`, prepend the anchor to that prompt.
3. For tileset entries with `lower` and `upper`, prepend the anchor to both descriptions and pass them as the lower/upper tileset inputs.
4. Use the entry's `tool`, `size` or `width`/`height`, `n_directions`, `animations`, `layers`, and `anchor` fields. Buildings are single-image (`create_map_object`/`create-image-pixflux`); `create_map_object` downloads are flattened on grey, so run `node scripts/sprites/key-out-bg.mjs <base.png>` after saving. Manifest `tool` names are short repo labels; map them to the actual PixelLab surface before calling tools (`create_character`, `isometric_tile`, `create_topdown_tileset`, `create_map_object`, or REST `create-image-pixflux` for large hero assets). Character generation uses `generationSize` and optional `generationMode`; character `size: 92` remains the engine cell.
5. Save output to the path contract above.
6. Bump `style.assetVersion` only when PNGs on disk actually change; manifest-only edits (prompts, comments, anchors) must not bump it.
7. Edit palette keys or colors only in `manifest.palettes` inside `manifest.yaml`.

Use `curl --fail` when downloading direct Pixellab URLs. Pixellab may return non-PNG JSON while a job is still pending; `--fail` prevents accidentally saving that response as an image.

Use `npm run sprites:plan -- --ids=<manifest-id>` for a manifest-backed dry run before generating. The plan prints the selected IDs, expected output paths, tool names, dimensions, and style-anchored prompts without calling external services.

## Add One Character

This is the canonical character procedure. PixelLab parameter definitions and lifecycle details live in [`docs/pixellab-reference.md`](../../docs/pixellab-reference.md).

1. Add the `agent.*` entry to `manifest.yaml` before generating. Include the subject-only `prompt`, `tool: create_character`, `n_directions: 8`, engine `size: 92`, integer `generationSize` from 32 through 128, optional `generationMode`, animations, palette, anchor, and reviewed material metadata. Use `generationSize: 92 # generation size unverified — inherited default` only when generation history is unknown.
2. Preview the manifest-backed request: `node scripts/sprites/plan.mjs --ids=<sprite-id> --group read --frames 4`. Confirm its anchored prompt, generation size/mode, 92px engine cell, expected 736x920 sheet, output path, direction jobs and live `/v2/balance` before **any** bake. Inherited sizes yield provisional costs, not verified production quotes.
3. Call `mcp__pixellab__create_character` with `description` (`style.anchor` plus the entry prompt), `name`, `size` (equal to `generationSize`; the former `image_size` object is rejected since 2026-09), `n_directions=8`, `view="low top-down"`, `outline="single color black outline"`, `shading="basic shading"`, `detail="medium detail"`, and `mode` from `generationMode` (default `standard`). The MCP tool takes no `seed`. Pro mode ignores the outline/shading/detail hints. Save the returned `character_id`.
4. Call `mcp__pixellab__animate_character` twice with that `character_id`, `mode="template"`, all eight `directions`, and `template_animation_id="walking-6-frames"` then `template_animation_id="breathing-idle"`.
5. Call `mcp__pixellab__get_character` with `character_id` every 60 seconds (or block on `mcp__pixellab__wait_for_jobs` between checks) until both animations report 100%. Download the completed ZIP URL to `output/character-mcp-cache/<sprite-id>.zip` with `curl --fail`.
6. Assemble the runtime sheet with explicit animation IDs, never frame-count inference: `node scripts/sprites/generate-character-mcp.mjs --id=<sprite-id> --zip=<path> --character-id=<id> --walk=<animation-id> --breathingIdle=<animation-id>`. To replace only a named base-sheet group, use `--group=breathingIdle --animation-group-id=<id>` instead of the two group flags. Assembly requires eight directions, centres each frame in the 92px cell (cropping padded exports), and writes the 736x920 sheet plus ledger metadata only after all frames assemble. Supply `--generation-size=<verified-size>` when the entry has an inherited default.
7. Confirm the artifact: `file claudeville/assets/sprites/characters/<sprite-id>/sheet.png`. The result must be a 736x920 PNG.
8. Select or add `palette_layer`. Edit `manifest.palettes` in `manifest.yaml` only for a shared palette change. Add reviewed material/emissive/occluder metadata and a `PROFILES` entry in `author-roster-channels.mjs` whenever required by sidecar declarations; never infer emission from brightness. Then run `node scripts/sprites/author-roster-channels.mjs` (Command's, Tavern's, Harbor's, and Watchtower's material sidecars — plus Forge and Mine timber upgrades — come from `scripts/sprites/paint-facade-materials.mjs` instead).
9. Run `npm run sprites:audit-refresh`. This must cover ID, manifest/PNG/palette, roster-profile, and channel validation before the character is accepted.
10. Create and inspect character evidence with `node scripts/sprites/contact-sheet.mjs --groups=characters`. Run `npm run verify:render` and review every direction and representative walk/idle frames in World mode. On a hardware WebGPU host, capture frozen frames with `npm run visual:capture -- --out=<dir>` and compare them with `npm run visual:gate -- --candidate-dir <dir>`.
11. Bump `style.assetVersion` only after PNG bytes change, then rerun `NODE_NO_WARNINGS=1 node scripts/sprites/manifest-validator.mjs`. Do not bump it for manifest-only metadata or comment changes.

Every character may declare `animationGroups: { walk: { rows: [0, 5] }, breathingIdle: { rows: [6, 9] } }`; ranges are inclusive and cannot overlap. Optional `provenance: { characterId, animationGroupId, generationSize, generationMode }` stores only known source facts; unknown IDs stay absent. `animationGroupId` identifies the most recently assembled named group (full two-group assembly omits this singular field). The separate optional `actionStrip` contract keeps its own `path`, `cell`, named `groups` with `rows`/`hold`, `grip`, and `provenance`; do not widen or repurpose the base sheet for new actions.

For a reviewed direction repair, add `--directions=north,north-east,north-west` to a named-group assembly. Other columns and groups remain untouched. If v3 exported an extra leading reference frame, explicitly pass `--skip-reference`; frame counts are still validated after that selection. When the repair's verified PNG canvas differs from the original rig metadata, pass `--source-size=<actual-size>`; this controls centering/cropping, not generation size. The ledger records `repairedDirections`, `skippedReference`, and `animationSourceSize` for this partial assembly. Keep the original and repair group IDs in the execution record so the mixed-source sheet can be reproduced.

The planner quotes v3 animation generations as `ceil(width * height * frames / 65536)` per direction using the source generation size, and template animation as one generation per direction when a matching template exists. These animation costs are separate from the character rig's `generationMode`. It parses `.dev.vars` with the shared token loader (`PIXELLAB_API_TOKEN`, or `PIXELLAB_AUTHORIZATION`, quoted or bare, with an optional `Bearer ` prefix); never source that file or print credentials. Tier 1 / 2,000 generations was verified on 2026-09-05; only the live balance authorizes a new batch.

## Add An Action Strip

An action strip is the optional second PNG beside a character sheet
(`characters/<id>/actions.png`, 8 direction columns × N rows of the 92px engine
cell) that carries authored poses the base sheet has no rows for. Every current
character ships one: strips carry 55 rows (rows 0–54 / 5060 px tall) in 14 named
groups. Across the 46-character roster every character ships all 14 groups
(`read`, `wait`, `sit`, `strike`, `tinker`, `gaze`, `celebrate`, `think`,
`drink`, `run`, `talk`, `errored`, `doze`, and `plan` — 644 named groups total). The full field contract is
in [`docs/material-channel-contract.md`](../../docs/material-channel-contract.md)
§Action Strips (contract C2).

1. Record the source rig once: `provenance: { characterId: <uuid> }` on the
   character entry. Every shipped sheet's rig was recovered by comparing each
   server rotation against the shipped south idle cells; the four previously
   recorded IDs agreed with that comparison.
2. Quote before spending: `node scripts/sprites/generate-action-strip.mjs --ids=<id> --plan`
   prints the live `/v2/balance`, the rig's export canvas, and
   `ceil(canvas² × frames / 65536) × 8` generations per named group. The canvas
   is the rig's real export size (76–144px across this roster), not the entry's
   `generationSize`; several rigs therefore cost 2 generations per direction.
3. Generate and assemble: the same command without `--plan`. Groups are
   requested one at a time because Tier 1 allows **8 concurrent background jobs**
   and one 8-direction group fills them; a concurrency `429` is retried, not
   failed. Frames cache under `output/action-strip-cache/`, so `--assemble-only`
   re-assembles and re-reviews without spending anything.
   Frame caches include the source animation URL's path identity, so a new rig
   or repaired direction cannot reuse an older pose's cached pixels.
4. Review every direction at 1×/2×/3×: `--contact-sheet=/tmp/strip-{id}.png`.
   Regenerate one group with `--groups=<name> --force` when hands, hats, or
   props clip the cell, optionally narrowed with
   `--directions=north,west` to only the failing columns; leave a character
   strip-less rather than shipping a bad pose — the fallback is
   byte-identical. The v3 `wait` rows piloted on 2026-09-06 were rejected
   twice (the rigs re-drew the held staff or spear into a hand); plan 7.3's
   pose strips below replaced that route.
5. Author strip companions with `node scripts/sprites/author-roster-channels.mjs`
   (it covers sheet and strip from one profile) when the entry declares
   sidecars, then `npm run sprites:audit-refresh`.
6. Bump `style.assetVersion` once after the strip PNGs land.

### Pose strips: work, wait and sit (plan 7.3 / 7.1)

The `wait`, `strike`, `tinker`, `gaze` and `sit` groups are skeleton-v3 pose
strips on the work facings E/W/SE/SW, generated from the base sheet itself so
the feet stay on the V7 anchor:

1. `node scripts/sprites/generate-pose-strip.mjs --id=<id> --groups=strike,tinker,wait --clip --plan`
   quotes the job (a 15-frame clip bills 4 generations per direction, a
   3-frame `wait` alone 2). The first frame is the idle row-6 cell, only arm
   joints move (head, shoulders, hips, knees and ankles are copied), the
   profile's baked prop hand (`PROPS`) is frozen and the gesture is
   empty-handed. Keep object nouns out of `action` labels: the model draws
   them into every frame.
   Queued skeleton jobs save a `.job.json.pending` receipt before waiting
   (up to 60 minutes). After an interruption, rerun the same command to
   resume the paid job rather than queue it again; successful jobs replace
   the receipt with the completed cache.
2. `node scripts/sprites/feet-audit.mjs --id=<id> --strip=<stage png> --groups=<name:a-b,…> --contact-sheet=<png>`:
   feet within ±2 px, no new detached fragment ≥ 3 px, the non-arm identity
   diff under its cap (it reads the stage json's keypoints), and the `wait`
   hand ≥ 3 px above the head. Ship only groups whose four facings pass.
   A profile whose idle carries a detached prop (gpt54's floating wrench)
   fails identity when the model drops or moves it: re-cut the cached jobs at
   no cost with `--assemble-only --freeze-detached` (every non-body island is
   cleared and the idle cell's detached props are pasted back pixel-exact).
3. `node scripts/sprites/assemble-action-strip.mjs --id=<id> --stage=<stage png>[,<stage png>] [--groups=wait,strike]`
   rebuilds `actions.png` (the single writer; 7.1 sit stages are picked up
   from `output/waking-isle/Villagers/sit/`) and prints the `actionStrip`
   record (one group and one provenance key per line) to paste into
   `manifest.yaml`; then run step 5 above and `feet-audit.mjs --id=<id>` on
   the shipped strip.

The current 46-character roster ships all 14 named groups (`read`, `wait`,
`sit`, `strike`, `tinker`, `gaze`, `celebrate`, `think`, `drink`, `run`, `talk`,
`errored`, `doze`, and `plan`) on all 46 characters (644 named groups total). A work body and its downbeat share the
cell-selection timestamp: do not resample the wall clock in the overlay, or a
cycle-boundary contact flash can land on the previous wind-up frame.

The 7.1 rest seat uses the `sit-front` group on SE/SW only (settle + two held
samples, 2 generations per facing): `seatFrontSkeleton` drops hips, head and
shoulders onto the seat, turns the knees toward the camera with joint `depth`,
rests the free hands on the knees and keeps the prop hand still; detached idle
props (sparkles, a floating wrench) are frozen pixel-exact and every other
detached island is cleared. `--seat-front='{…}'` tunes a body family (slim
light-armour bodies need `hipDrop 1.15, kneeOut 0.45, kneeDown 0.6,
handAlong 0.9, kneeDepth 110, handDepth 60`), `--freeze=<facing>@x0,y0,x1,y1`
pins a planted prop (Sonnet's staff). Keep "bench" out of the prompt (the
model paints one). A reviewed candidate is staged as
`output/waking-isle/Villagers/sit/<id>.sit.png` (8 × 2 cells: settle, held)
plus `<id>.sit.json` (`groups.sit.hold`, per-facing `seatLine`, provenance),
judged over a bench front covering everything below `seatLine`, and audited
with `feet-audit.mjs --groups=sit:0-1 --reference=group --directions=se,sw`.

### Custom-animation groups and wrist tables (hero pass, 2026-10-13)

Robed or prop-holding profiles keep their prop far better under PixMiniMax
than v3: request one facing per job (MCP `animate_character`, `mode:
pixminimax`, `frame_count: 8`, an `initial_pose` that names the held prop and
a `subject_description`), then stage the chosen frames without spending:

```bash
node scripts/sprites/stage-animation-strip.mjs --id=<id> --group=think \
    --animation=claudeville-think-pmm --frames=3,6,8 --hold=2 \
    --directions=south-east,east,west,south-west --seat
node scripts/sprites/feet-audit.mjs --id=<id> --strip=output/pose-strips/<id>.think.png --groups=think:0-2 --directions=se,e,w,sw
node scripts/sprites/assemble-action-strip.mjs --id=<id> --stage=output/pose-strips/<id>.think.png
```

A second staging run with other `--directions` merges into the same stage, so a
re-rolled facing can come from a second animation. `generate-pose-strip.mjs
--group-override='{"wait":{"clearance":0,"frames":[…]}}'` retunes a skeleton
group for one profile (Opus's hat made the stock wait arm overreach).

A wide hat, hood brim or wide sleeves make the skeleton `wait` arm overreach,
because it clears the hat tip. Author `wait` for those bodies with
PixMiniMax instead ("raises the free empty hand up high beside the head, palm
open"). The feet audit's clearance check fails that pose by design.

Before any skeleton job on a prop-holding body, give its `PROPS` entry in
`generate-pose-strip.mjs` a `hands` map for **every** facing you generate.
`heldText()` tells an unmapped facing that it has "both hands empty", so the
model drops the prop (the cause of Sonnet's 2026-10 staff drift).

A body that sinks into the grass can be lifted without spending generations:
`node scripts/sprites/value-lift.mjs --id=<id> [--k=1.6] [--dry-run]` remaps
only green-to-teal garment pixels (HLS hue 95–185°, above the outline floor)
toward lighter values in `sheet.png` and `actions.png`, and saves the unlifted
copies to `output/value-lift/<id>/`; `--check` proves the shipped PNGs are
exactly that lift, until new rows are appended. The lift is not idempotent:
never run it twice on the same PNG. After a sprite is lifted, skeleton-v3
strips snap to the lifted sheet and need nothing, while PixMiniMax animates
the PixelLab rig in its original colours. Lift only those stages, with
`--in=<stage png> --out=<png>`, before assembly. Then re-sample
`paletteSource` and the emissive `PROFILES` colours. The three DeepSeek
Flash rungs ship lifted at k = 1.6 (2026-10-15).

A regenerated or new Codex or Astra body needs its `models[id].wristR` tables
in `claudeville/assets/sprites/characters/anchors.json` (read by
`CodexWeaponPose.js`):
`node scripts/sprites/measure-wrists.mjs --id=<id> --overlay=<png>` (base
sheet) or `--strip-group=run` proposes them from one PixelLab skeleton
estimate per cell (≈0.1 generation each, cached by cell hash). Review the
overlay before pasting into `anchors.json`; fix outliers by hand.

### Run gait strips (plan 7.5)

All 46 characters ship a six-frame `run` group in eight directions. Codex
and Astra wrist anchors live in `claudeville/assets/sprites/characters/anchors.json`
(`models[id].wristR`, read by `CodexWeaponPose.js`). Follow these steps to add a cycle.

1. `node scripts/sprites/generate-pose-strip.mjs --id=<id> --groups=run-skel
   --directions=south,south-east,east,north-east,north,north-west,west,south-west
   --agent=<name> --item=7.5 --plan` quotes the `running-6-frames` template
   posed by `skeleton-v3` mode (≈ 3 generations per facing measured, 2–4
   documented). `--groups=run` is the plain `template` mode (1 per facing);
   robe and cape pilots preferred `run-skel` to avoid props popping in, robes
   redrawn as trousers, and capes coming and going. Both groups share the rig's
   `running-6-frames` animation type, so each facing's record is pinned by the
   animation group id in the stage json; a skeleton job can outlast
   `waitForCharacterAnimation`'s 6-minute stall guard, so rerun with
   `--assemble-only` once the record lands instead of requesting again.
2. Staging seats the cycle (`seatGait`): each facing drops by one amount so
   its most grounded frame stands on the base sheet's V7 foot line, then a
   flight frame floats at most `--gait-lift` px (default 2).
3. `feet-audit.mjs --id=<id> --strip=<stage png> --groups=run:0-5` audits
   all eight directions by default. A running cycle lifts its feet. In gait
   mode, `dy` measures the frame’s foot line against the
   anchor and `dx` measures the body's sideways hop (idle head band against the
   cycle median), both ±2 px; fragments as usual; `flicker` fails a frame
   whose colour histogram differs from the rest of its cycle by more than
   `--flicker-max` (default max(0.3, 1.5 × the profile's own worst walk
   frame)). Judge the contact sheet at z2 as well: cloth smear and a staff
   popping in pass the numbers.
4. `assemble-action-strip.mjs --stage=<stage png> --groups=run` appends the
   rows after `gaze` (a `run-skel` stage ships as group `run`) and records
   `provenance.templateStrips` (the animation mode and the animation group id
   per facing). The runtime consumer is `AgentSprite._runGaitDue` /
   `ActionVocabulary.resolveTravelGait` (top rung, urgent trip, one run frame
   per 9 px of travel; see the Run gait row in `docs/motion-budget.md`).

## Manifest-Driven Bulk Bake + Contact Sheets

`scripts/sprites/bake-manifest.mjs` is the supported bulk-rebake path: it reads prompt, dimensions, and output path straight from `manifest.yaml` (`style.anchor` + entry prompt), calls REST pixflux, keys out the edge background, and writes the manifest-implied PNG. Building overlay layers are addressed as `--ids=building.<id>.<layerName>`. Raw API responses cache under `output/pixellab-cache/bake/`; `--force` ignores the cache, `--dry-run` prints the plan. Characters and terrain tilesets are out of scope (different generation surfaces).

For a cached raw with an opaque near-black matte, run `node scripts/sprites/key-out-bg.mjs --dark --raw=<raw.png> --out=<final.png>`. This preserves the raw and uses a tighter RGB distance of 36. Use `--tol=<distance>` to adjust it, or pass positional PNG paths with `--dark` to key them in place.

After a batch, produce review evidence without opening individual files:

```bash
node scripts/sprites/bake-manifest.mjs --ids=prop.well,prop.runestone
node scripts/sprites/contact-sheet.mjs --groups=props   # or all families
```

Contact sheets land in `output/sprite-contact-sheets/<family>.png` (pngjs montage, manifest order, dark checkerboard so alpha reads). `scripts/sprites/pixellab-rest.mjs` holds the shared REST/key-out helpers for new bake scripts.

## Material Sidecars And Deterministic Atlases

Material metadata is optional and must not change Canvas rendering. Read
[`docs/material-channel-contract.md`](../../docs/material-channel-contract.md)
before authoring a companion channel.

The committed `world-pilot` atlas holds 18 reviewed IDs packed at `2048×1056`
(maxWidth 2048, 2 px padding, nearest sampling): all nine landmarks with their
overlay layers/frames, the lantern and brazier props, the two water terrain
transitions (`terrain.shore-shallow`, `terrain.shallow-deep`), and the three
light overlays. Terrain has 15 manifest entries: eight Wang tilesets
(`terrain.grass-dirt`, `terrain.grass-cobble`, `terrain.grass-shore`,
`terrain.shore-shallow`, `terrain.shallow-deep`, `terrain.cobble-square`,
`terrain.sand-alt`, `terrain.marsh-reed`) and seven toroidal `128×128` grain
plates (`terrain.grain.{meadow,dirt,sand,marsh,cobble,plaza,ashlar}`; the six
ground plates plus dressed ashlar for walls and quays). Characters use
standalone sheets with eight directions and ten animation rows, plus the
separate action-strip PNG.

```bash
# Deterministic dry-run; no files written.
npm run sprites:atlas-plan -- --atlas=world-pilot

# Bake albedo + default/authored material, emissive, and occluder channels.
npm run sprites:atlas-bake -- --atlas=world-pilot

# Schema, source hash, dimensions, alpha bounds, matching rectangles, frame
# tags, nearest sampling, padding extrusion, and orphan checks.
npm run sprites:channels-validate
npm run sprites:validate

# Output-only visual evidence, one montage per channel.
npm run sprites:channels-contact-sheet -- --atlas=world-pilot
```

`atlas-bake` rejects an ad-hoc `--ids` override. Change `atlases[].ids` in the
manifest so broad membership is explicit and reviewable. Unchanged source PNGs
produce byte-stable channel PNGs and metadata; metadata contains no timestamp.

Absent individual sidecars use generated safe defaults and do not load a
checkerboard. To create a reviewed correction, paint exact rectangles/points:

```bash
npm run sprites:sidecar-mask-fix -- \
  --id=building.command \
  --channel=emissive \
  --paint=rect:80:127:7:10:#ffd98aff \
  --dry-run
```

Remove `--dry-run` only after checking the coordinates, add the matching
`materialSidecar`, `emissiveSidecar`, or `occluderSidecar` manifest opt-in, then
rebake and review the channel contact sheet. Do not use automatic luminance
thresholding as a substitute for authored emission.


## Nano Banana 3 Post-Processing (`finish-nb3.mjs`)

Nano Banana 3 produces `1024x1024` native-RGBA PNGs (alpha=0 background when prompted), often on an exact `4x`, `8x`, or `13x`–`16x` macro-pixel grid. Raw outputs carry diffusion softness and never pass `npm run art:gate` directly. Use `npm run sprites:finish-nb3` to convert them deterministically:

```bash
# 1. Prepare a pixel-locked 1024x1024 input canvas (4x padded building or 2x2 character quad sheet)
npm run sprites:finish-nb3 -- --prepare-canvas=edit --in=claudeville/assets/sprites/buildings/building.forge/base.png --out=/tmp/forge_4x.png
npm run sprites:finish-nb3 -- --prepare-canvas=quad-sheet --character=agent.claude.opus --dir=e --cell-pad=128 --out=/tmp/opus_e_quad.png

# 2. Finish a standalone landmark/prop (unzoom -> ART_RAMPS quantize -> #060402 outline)
npm run sprites:finish-nb3 -- --mode=sprite --in=<raw.png> --palette=building --outline --out=<out.png>

# 3. Diff-extract a zero-shift surgical overlay (Chronicle dressing / rest mask) onto byte-exact base
npm run sprites:finish-nb3 -- --mode=overlay --in=<edited.png> --base=<base.png> --pad-y=12 --out=<layer.png>

# 4. Finish a 64x64 RPG bust portrait (`manifest.yaml` `portrait: characters/<id>/portrait.png`)
#    Quantizes strictly onto the character's own sheet.png palette (0 new colours, binary alpha)
npm run sprites:finish-nb3 -- --mode=portrait --in=<raw.png> --character=<sprite-id> --size=64 --out=claudeville/assets/sprites/characters/<sprite-id>/portrait.png

# 5. Slice a pre-padded 2x2 action sheet into foot-locked 92x92 cells
npm run sprites:finish-nb3 -- --mode=action-strip --in=<sheet.png> --character=<sprite-id> --dir=e --pre-padded-cell=128 --out=/tmp/strip.png

# 6. Species-locked vegetation with optional bare-trunk pairing
npm run sprites:finish-nb3 -- --mode=vegetation --in=<raw.png> --width=<w> --height=<h> --palette=vegetation-leafy --out=<out.png>

# 7. Fauna sprite sheet (shared cell pitch) and UI medallion
npm run sprites:finish-nb3 -- --mode=fauna-sheet --in=<raw.png> --cols=5 --rows=4 --cell-w=<w> --cell-h=<h> --out=<out.png>
npm run sprites:finish-nb3 -- --mode=medallion --in=<raw.png> --size=64 --out=<medallion.png>

# 8. Repeated-edge 9-slice UI chrome tile and seamless parallax horizon band
npm run sprites:finish-nb3 -- --mode=nine-slice --in=<raw.png> --size=15 --slice=5 --out=<tile.png>
npm run sprites:finish-nb3 -- --mode=horizon-band --in=<raw.png> --width=512 --height=64 --courses=3 --out=<band.png>
```

`finish-nb3.mjs` modes are `sprite`, `overlay`, `portrait`, `action-strip`,
`vegetation`, `fauna-sheet`, `medallion`, `nine-slice`, and `horizon-band`.
Use `vegetation` to fit a species palette and optionally pair a trunk with
`--pair-trunk`. Use `fauna-sheet` to slice `cols`×`rows` cells at a shared pitch,
`medallion` to center a 64px emblem, and `nine-slice` to build a symmetric
repeated-edge UI tile. The `horizon-band` mode chroma-keys and enforces a
seamless `x=0`/`x=w-1` wrap with 2–4 stepped luminance courses.
`--prepare-canvas` takes `edit` (padded/upscaled base sprite) or `quad-sheet`
(character cell).

The 46 characters have 138 reactive portraits. Each trio consists of `64x64`
binary-alpha PNGs named `portrait.png`, `portrait.alert.png`, and
`portrait.celebrate.png`. Declare them in the manifest as `portrait`,
`portraitAlert`, and `portraitCelebrate`. Finish each source with
`--mode=portrait --character=<sprite-id> --size=64` so pixels
quantize strictly onto that character's `sheet.png` palette (0 new colours).
`manifest-validator.mjs` checks each declared portrait path, `64x64` dimensions,
and binary alpha.

`AvatarCanvas.js` selects the default, alert or celebration bust in every
portrait slot. The `sheet`, `nicheRoomy` and `hero` slots show the full bust.
Compact `niche` and `chip` slots show a 1:1 face window from the same reactive
bust. If no bust is available, `portraitCrop` frames the south-facing idle
sprite on the character sheet, with optional `portraitFace` for alignment.

## Deterministic Bakers And Art Gates (v0.73–v0.78)

- `scripts/sprites/bake-photometric-surface.mjs` solves four cardinal Nano
  Banana 3 clay relights (`--left`, `--right`, `--top`, `--bottom`) against
  `base.png` into tracked 1× `.relief.png` masters under
  `scripts/sprites/sources/photometric/` (albedo-invariant gradients + crevice
  AO; optional `surface-v1` bake and normal preview).
- `scripts/sprites/bake-depth-channels.mjs` bakes WebGPU `surface-v1` pages
  (16-bit height, oct64 normal, curvature/AO, relief materials) for buildings
  and `PHOTOMETRIC_STANDING_TARGETS`; `--check` validates in memory and compares
  against on-disk pages (currently 81 surface pages from 81 tracked relief
  masters). `scripts/sprites/bake-surface-channel.mjs --check` verifies authored
  landmark `base.occluder.png` surface codes.
- `scripts/sprites/art-analyze.mjs` is the offline analyzer and ratcheted CI
  gate; `scripts/sprites/art-budget.json` holds the global rules and legacy
  allowlist. In CI, `npm run art:gate` runs `art-analyze.mjs --gate` and
  fails on colour, semi-alpha, Tier-A, terrain-ramp, grain, and feet-audit
  regressions. Use `--json`/`--flagged` for inspection, `--update-budget`
  to ratchet on reviewed improvements, and
  `--allow-loosen` only with explicit review.
- `scripts/sprites/emissive-sidecars.mjs` deterministically derives and ramps
  emissive sidecars for world emitters that declare `emissiveSidecar`,
  preserving `emissiveFamily: 'cool'` entries; `--check` fails if a run would
  change a PNG.
- `scripts/sprites/bake-thresholds.mjs` rebuilds the Command gate and Archive
  lancet closed/ajar/open reveal strips from tracked sources inside the moving
  doorway while preserving the shading behind the door. `--check` verifies shipped
  bytes.
- `scripts/sprites/paint-facade-materials.mjs` authors `base.material.png`
  facade regions for Command, Tavern, Harbor, and Watchtower, upgrades
  Forge/Mine timber masks, and retones plum-mauve oak to C1 `ART_RAMPS.timber`;
  `--check` fails when stale and `sprites:audit-refresh` includes it.
- `npm run sprites:check-bakers` runs `--check` for the 22 reviewed
  deterministic bakers. It reads shipped inputs and writes nothing.

## Smoke Before Bulk Work

Before broad regeneration, prove the pipeline with one low-risk asset:

1. Pick one manifest entry, usually a prop/status overlay with high visibility.
2. Call the Pixellab tool for only that entry.
3. Save the PNG to the manifest-implied path.
4. Verify with `file <path>` and `npm run sprites:validate`.
5. Review in the browser if the asset is visible in World mode.

For direct JSON-RPC smoke tests, the known-good sequence is:

```text
initialize -> tools/list -> tools/call(create_isometric_tile) -> poll get_isometric_tile -> curl --fail download
```

## Prioritizing Regeneration

Do not regenerate by manifest order. Rank candidates by runtime impact:

1. Missing PNGs for currently referenced manifest IDs.
2. Globally visible UI/status assets such as `overlay.status.effortLow`.
3. Size or shape mismatches against `manifest.yaml` and `SpriteSheet.js`.
4. Hero buildings and high-traffic props.
5. Decorative vegetation/atmosphere.

Do not treat `736x920` character sheets as suspicious by default. That is the expected size for 8 directions × 10 animation rows × 92px cells.

## Validation

Run after sprite changes:

```bash
npm run sprites:audit-refresh
npm run sprites:check-bakers
npm run art:gate
```

`sprites:audit-refresh` runs the ID audit, manifest/PNG/palette/character-sheet/
channel validation, `author-roster-channels.mjs --check`, and
`paint-facade-materials.mjs --check`. `sprites:check-bakers` runs `--check` for
the reviewed list in `scripts/sprites/check-bakers.mjs`. `art:gate` enforces
the ratcheted `art-budget.json` budget.

`npm run sprites:validate` (included in `sprites:audit-refresh`) checks expected
paths, orphan PNGs, duplicate PNGs, `manifest.palettes` integrity, character-sheet
shape/motion, equipment PNG dimensions, atmosphere PNG dimensions, and
unreferenced IDs in runtime inventory groups. Unreferenced IDs outside the
allowlist and incorrect character sheet, portrait, building base or equipment
dimensions fail validation. The corner-alpha and fill-ratio cube checks are
advisory, as are dimension checks for props, vegetation, accessories, status
overlays, bridges and non-base building layers. Review regenerated assets in
the browser or with `scripts/sprites/contact-sheet.mjs`.

For visual regression checks:

```bash
npm run verify:render
```

On a hardware WebGPU host, compare frozen world frames against the goldens:

```bash
npm run visual:capture -- --out=output/visual-capture/sprite-review
npm run visual:gate -- --candidate-dir output/visual-capture/sprite-review
```

If dependencies are unavailable and installing them is out of scope, use fallback validation:

```bash
file claudeville/assets/sprites/path/to/touched.png
```

Then inspect `manifest.yaml`, `AssetManager._pathFor()`, and browser output for checkerboard placeholders.

## Commit Hygiene

For broad sprite work, commit in small batches by category or runtime impact. Do not mix generated PNGs with renderer code unless both are required for the same visible behavior.
