# PixelLab Reference

## When to read this

- You are picking a PixelLab tool to bake or edit a sprite and the choice is not obvious.
- You hit a parameter enum (`outline`, `shading`, `detail`, `view`, `tile_shape`, `tile_type`) and need the valid values.
- You see an unfamiliar HTTP status (423, 429) or an unexpected ZIP layout and need to know what's normal.
- You need to know whether a capability lives in the MCP server or only in the REST API.

For the complete character workflow and tactical validation commands, use [`scripts/sprites/generate.md`](../scripts/sprites/generate.md). This document is only the PixelLab API, lifecycle, and pitfalls reference.

## Subscription budget

Verified 2026-09-05: **Tier 1 (Pixel Apprentice)** provides **2,000 generations per month**. That is a dated tier observation, not a standing allowance or a current balance. Before **any** bake, check `GET https://api.pixellab.ai/v2/balance` (the sprite planner does this read-only) and price the intended direction jobs. Never assume credit fallback or a higher subscription tier.

Character production identity is recorded in optional manifest `provenance` (`characterId`, `animationGroupId`, `generationSize`, `generationMode`), never credentials. Named `animationGroups` map inclusive base-sheet row ranges (`walk` 0–5, `breathingIdle` 6–9); explicit exported animation IDs select assembly inputs, not their frame counts. Unknown historical provenance stays absent. New action strips remain separate assets with their own named groups and provenance; see the character runbook.

Approximate cost per asset family (so an agent can sanity-check before kicking off a bulk bake):

| Operation | Cost |
| --- | --- |
| `create_character` standard mode (4 or 8 directions) | 1 generation |
| `create_character` pro mode | 10–25 generations (size 76: 10, measured 2026-10-13 and 2026-10-15) |
| `create_character` v3 mode | 2–9 generations |
| `animate_character` template mode (per animation, full 8-direction rig) | 1 generation per direction, 8 total |
| `animate_character` v3 mode | `ceil(width * height * frames / 65536)` per direction on the generated canvas, which the silhouette can grow past the source size |
| `animate_character` skeleton-v3 mode | 2–4 generations per direction |
| `animate_character` pro mode | 20–40 generations per direction |
| `create_isometric_tile` | 1–2 generations |
| `create_tiles_pro` | 20 (small/medium) or 25 (larger sizes) |
| `create_topdown_tileset` standard mode | 1–4 generations, usually 3–4 |
| `create_map_object` | 1 generation |
| REST `create-image-pixflux` | 1 generation |

A standard-mode character rig (`create_character` + two 8-direction `template` animations) costs 17 generations (1 create + 8 walk + 8 idle); the current 46-character roster would therefore be 782 generations at that rate before pro/v3/pixminimax/skeleton-v3 or action-strip extras. A full sprite refresh including buildings, overlays, and terrain has no fixed total; price the intended per-asset operations from the live manifest and `/v2/balance`.

## Authoritative external references

When the local doc is silent or stale, fetch directly. The official files are LLM-friendly and small.

| URL | Size | Use it for |
| --- | --- | --- |
| `https://www.pixellab.ai/llms.txt` | ~200 lines | First orientation; index of every doc page and tool. Rechecked 2026-04-29. |
| `https://www.pixellab.ai/llms-full.txt` | ~3,700 lines | Full prose for every tool when you need behavioral nuance. |
| `https://api.pixellab.ai/v2/llms.txt` | ~2,000 lines | Endpoint signatures, parameter shapes, status codes. Rechecked 2026-04-29. |
| `https://api.pixellab.ai/v2/openapi.json` | ~250 KB JSON | Machine-readable schema. The llms.txt enums sometimes truncate with `...`; OpenAPI is the source of truth. |
| `https://www.pixellab.ai/create-character` (browser) | n/a | Live `template_animation_id` dropdown when the documented enum is incomplete. |

Re-fetch when an MCP call returns an error you do not recognize, when a parameter set seems wrong, or when a capability you remember is not visible.

## MCP vs REST boundary

The PixelLab MCP server (configured via `claude mcp add --transport http pixellab https://api.pixellab.ai/mcp --header "Authorization: Bearer YOUR_TOKEN"`; the repo's Codex config mounts it from `.codex/config.toml`) exposes an asset-creation and editing subset. ClaudeVille uses both surfaces. Tool names and parameters below were rechecked against the mounted server's schemas on 2026-09-27; re-read a tool's schema before a paid call.

**Available via MCP (`mcp__pixellab__*`):**

| Tool | Purpose | Canvas range |
| --- | --- | --- |
| `create_character` | 4- or 8-direction character (standard / pro / v3) | `size` 16-128 px (v3 up to 256; pro returns frames at exactly that size) |
| `animate_character` | Animate an existing character (template / skeleton-v3 / v3 / pro) | inherits character size |
| `create_isometric_tile` | Single isometric tile | `size` 16-64 px (24+ recommended) |
| `create_map_object` | Transparent-BG prop | `width`/`height` 32-400 px |
| `create_topdown_tileset` | Wang tileset for top-down terrain | 16 or 32 px tiles (64 in pro mode) |
| `create_sidescroller_tileset` | Sidescroller platform tileset | 16 or 32 px tiles |
| `create_tiles_pro` | Multi-shape tile grid (hex / hex_pointy / isometric / octagon / square_topdown) | 16-256 px tiles |
| `create_image_pixflux`, `create_image_pixen`, `create_image_pro` | Freeform images (no rig) | per model |
| `edit_image`, `edit_image_pixen`, `inpaint_image` | Edit or inpaint an existing image | per model |
| `image_to_pixelart`, `reduce_colors`, `unzoom_image`, `correct_pixelart` | Image cleanup and conversion | n/a |
| `get_balance`, `list_jobs`, `wait_for_jobs` | Balance and job lifecycle | n/a |
| `get_*` / `list_*` / `delete_*` | One per asset family above | n/a |

**REST (`https://api.pixellab.ai/v2/*`)**, some of which now also have the MCP counterparts listed above:

- General image generation: `create-image-pixflux`, `create-image-pixen`, `create-image-bitforge`, `generate-image-v2`, `generate-with-style-v2`, `generate-ui-v2`
- Edit / inpaint: `inpaint-v3`, `inpaint`, `edit-image`, `edit-images-v2`, `edit-animation-v2`
- Rotate: `rotate`, `generate-8-rotations-v2`, `generate-8-rotations-v3`
- Animate (non-character): `animate-with-text`, `animate-with-text-v2`, `animate-with-text-v3`, `animate-with-skeleton`, `interpolation-v2`, `estimate-skeleton`
- Outfit / pose / image ops: `transfer-outfit-v2`, `try-on`, `multi-image`, `pose-to-image`, `re-pose`, `reshape`, `resize`, `remove-background`, `image-to-pixelart`, `image-to-image-depth`, `unzoom-pixelart`, `reduce-colors`
- Maps: `create-map`, `create-map-new`, `extend-map`, `extend-map-v2`, `create-large-image`, `create-texture`
- Other: `create-instant-character`, `create-ui-elements`, `create-ui-elements-pro`, `create-sl-image-pro`, `create-character-with-4-directions`, `create-character-with-8-directions` (the MCP `create_character` wraps these last two)

**Why ClaudeVille uses both:** MCP `create_isometric_tile` caps at 64 px, and the repo's bake scripts call REST directly. The Painted Isle landmarks (Command, Archive, Task Board, Forge, Mine) were re-authored with REST `generate-image-v2` using the since-retired `building.observatory` as the style image (the Forge again on 2026-10-24, B3-04: a native 256×232 `create_image_pro` final with `building.tavern` as the style image and the operator-picked draft as the reference); the Portal (2026-10-01) was re-authored the same way with `building.command` as the style image; the Watchtower (288×384) carries manifest `tool: create_image_pro`; the Tavern (296×288, open-front) and the Harbor (384×284, 2026-10-15, quay and piers) are `create_image_pro` images with `building.command` as the style image. `scripts/sprites/bake-manifest.mjs` reads the manifest and calls REST directly using `PIXELLAB_API_TOKEN` or `PIXELLAB_AUTHORIZATION` from `.dev.vars`.

## Tool catalog

Per-tool quick reference. Inputs list the most-used parameters, not every option. See `https://api.pixellab.ai/v2/llms.txt` for full parameter shapes.

### `create_character`

- Inputs: `description`, `name`, `size` (16-128, up to 256 in v3; replaces the former `image_size` object, which the tool rejects since 2026-09), `n_directions` (4 or 8; pro and v3 are always 8), `view` (`low top-down` / `high top-down` / `side` / `oblique` beta), `outline`, `shading`, `detail`, `mode` (`standard` / `pro` / `v3`), `proportions`, `body_type` + `template` (`bear`/`cat`/`dog`/`horse`/`lion` for quadrupeds), `style_character_id` (pro only), `reference_image_url` / `reference_image_base64` (v3 only: rotates an existing south-facing sprite into 8 directions).
- Output: `character_id` + URLs for the 4 or 8 rotation images. **Async.**
- Older exports padded the canvas ~40% around the requested size; pro mode (verified 2026-09-02) returns frames at exactly `generationSize`. `generate-character-mcp.mjs` centres either shape in the 92px cell.
- Generation size vs engine cell size: character manifest `generationSize` supplies `size` to `create_character`; `size: 92` in the manifest is the separate engine-cell contract read by `SpriteSheet.js`. A generation size below 92 leaves margin inside the cell for animation overshoot.
- Repo usage: ClaudeVille agent characters in `claudeville/assets/sprites/characters/agent.*/sheet.png`.

### `animate_character`

- Inputs: `character_id`, `template_animation_id` (template and skeleton-v3 modes), `action_description` + `frame_count` (v3 mode, 4-16 even), `initial_pose` + `subject_description` + `frame_count` (pixminimax mode), `mode` (`template` / `skeleton-v3` / `v3` / `pixminimax` / `pro`), `directions` (defaults to all character directions in template mode, south only in v3), `animation_group_id` + `animation_name` (append directions to an existing group; repeat the group's name), `keep_first_frame` (v3).
- Output: per-direction frame URLs attached to the character record. **Async.**
- Repo usage: `walking-6-frames` + `breathing-idle` form every character's base sheet (assembled by `scripts/sprites/generate-character-mcp.mjs`). `running-6-frames` ships as the 8-direction, 6-frame `run` action-strip group on all 46 characters. Action-strip groups come from v3 (`scripts/sprites/generate-action-strip.mjs`), skeleton-v3/template pose strips (`scripts/sprites/generate-pose-strip.mjs`), or staged rig frames from v3/pixminimax/template (`scripts/sprites/stage-animation-strip.mjs`).

### `create_isometric_tile`

- Inputs: `description`, `size` (16-64 px), `tile_shape` (`thin tile` / `thick tile` / `block`), `outline`, `shading`, `detail`, `text_guidance_scale`, `seed`.
- Output: tile image. **Async.**
- Repo usage: floor rings, status overlays, head accessories. Pass `thin tile` for icons; `block` clips small assets.

### `create_map_object`

- Inputs: `description`, `width` + `height` (32-400 px; max 400×400 basic, 192×192 with inpainting), `view` (`low top-down` / `high top-down` / `side`), `outline`, `shading`, `detail`, `background_image` (base64, style match; width/height then come from it), `inpainting` (oval, rectangle, or mask).
- Output: object image with transparent background. **Async.**
- Repo usage: runtime equipment under `claudeville/assets/sprites/equipment/` and any prop that exceeds 64 px and needs transparency.

### `create_topdown_tileset`

- Inputs: `lower_description`, `upper_description`, `transition_description`, `tile_size` (16 or 32; 64 needs `mode: pro`), `transition_size` (0.0 / 0.25 / 0.5 / 1.0), `mode` (`standard` / `pro`), `view` (`low top-down` / `high top-down`), `outline`, `shading`, `detail`, `lower_base_tile_id` / `upper_base_tile_id` to chain connected sets.
- Output: 16 tiles (4×4) or, at full transition, 25 tiles (4×8) as a Wang set. **Async.**
- Repo usage: terrain tilesets in `claudeville/assets/sprites/terrain/`. Since v0.46 they are luminance sources for the ground bake (`GroundBake.js`), not stamped tiles.
- **Confirmed REST shape (2026-07-17, `scripts/sprites/pixellab-rest.mjs` `createTopdownTileset()`):** `POST /v2/create-tileset` → 202 `{tileset_id, background_job_id}`; poll `GET /tilesets/{tileset_id}` until 200. Response carries **16 individual 32×32 tiles** (`wang_0..15` with `corners` metadata, bit packing SE=1/SW=2/NE=4/NW=8) — no assembled sheet; stitch client-side (app cells are edge-mask indexed N=1/E=2/S=4/W=8; corner = OR of adjacent edges). `lower_reference_image`/`upper_reference_image` (`{type:'base64',...}`) strongly steers texture+hue and was the winning lever against off-family results (brick/mosaic motifs); water sets want detailed shading + "smooth continuous water surface" language. Driver: `scripts/sprites/bake-terrain.mjs` (cache-aware, `--force/--dry-run/--ids/--seed-offset`).

### `create_sidescroller_tileset`

- Same shape as topdown, plus `transition_description` describes a top decorative layer (moss, snow). No `upper_description`.
- Repo usage: not currently active.

### `create_tiles_pro`

- Inputs: `description`, `tile_type` (`hex` / `hex_pointy` / `isometric` / `octagon` / `square_topdown`), `tile_size` (16-256, default 32), `tile_height` (non-square), `tile_view` (or `tile_view_angle` 0-90 + `tile_depth_ratio` 0.0-1.0), `style_images` (1-4 reference tiles).
- Output: tile grid. **Async.** Cost 20-25 generations.
- Repo usage: not currently active. Use when terrain needs hex / octagon variants.

## Decision tree

You need to bake or edit X. Use this branching:

- **New character with directional walk + idle:** follow the canonical [Add One Character](../scripts/sprites/generate.md#add-one-character) procedure. Its manifest `generationSize` and optional `generationMode` are the request source of truth.
- **Building (single-image, ≤400 px):** per the building style contract (`docs/building-style-contract.md`), REST `generate-image-v2` (Pro) with `building.command` as the style image, or MCP `create_map_object` (`view: low top-down`, `outline: selective outline`, `shading: detailed shading`, `detail: high detail`). `create_map_object` downloads arrive flattened on grey — run `node scripts/sprites/key-out-bg.mjs <base.png>` to key out the background. `composeGrid` tile-slicing is retired; every building is one `base.png`.
- **Floor ring / status overlay (small isometric icon, transparent BG):** MCP `create_isometric_tile` `size` 32-64, `tile_shape: thin tile`. Use shape language in the description ("single-band ring", "triple-band").
- **Head accessory overlay (32 px, on top of head):** MCP `create_isometric_tile` `size` 32, `tile_shape: thin tile`. Differentiate with explicit shape words ("vertical pillar", "wreath", "halo") so overlays read distinctly at small size.
- **Terrain transition (Wang):** MCP `create_topdown_tileset` with `lower_description` + `upper_description` + optional `transition_description`. Pick `tile_size: 32` for 24+px legibility.
- **Multi-shape terrain set (hex, octagon, square at angle):** MCP `create_tiles_pro`. Use `tile_view_angle` for fine control.
- **Map concept image / freeform scene:** REST `create-image-pixflux` with `isometric: true`, `view: 'low top-down'`.
- **Equipment or prop with transparent BG, larger than 64 px:** MCP `create_map_object`.
- **Edit/inpaint an existing PNG:** MCP `edit_image`, `edit_image_pixen`, or `inpaint_image`, or the REST edit/inpaint endpoints (the Command gate was re-cut with REST `inpaint-v3`). Decide whether the cost of an edit is worth it vs. regenerating from scratch.

## Async / job lifecycle

Most MCP creation tools and several REST `v2/*` endpoints are asynchronous, but response status and wrapper shape vary by endpoint. Treat the official endpoint docs as the source of truth: some async endpoints return `202 Accepted`, others return `200` with a queued job ID, and some image endpoints return `200` with image data inline.

Common patterns:

- REST `create-image-pixflux` / `pixen` / `bitforge`: usually `200` with image data inline.
- Character creation and animation: persistent character or animation records; poll `get_character` (or block on MCP `wait_for_jobs`), and use the ZIP export when all required animations are complete.
- MCP isometric tiles, map objects, tilesets, and tiles-pro: usually return an ID or job handle; poll the matching `get_*` tool (or `wait_for_jobs`) until the image payload is ready.

Status codes:

- **200** — ready, payload available
- **202** — accepted, processing; poll the returned ID/job
- **423** — locked, still processing → poll again
- **429** — too many concurrent jobs → back off and retry
- **402** — insufficient subscription generations or credits for this operation; check `/v2/balance` and the operation's mode/cost before retrying. Do not assume credit fallback is funded.
- **422** — validation error (parameter shape wrong)
- **529** — rate limit exceeded (long-window cap, back off longer)

Poll cadence:

- Characters and full animation rigs: every 60s; full bake takes 5–10 min.
- Isometric tiles, map objects, single-image jobs: every 10–15s.

Character ZIP layout (read by `scripts/sprites/generate-character-mcp.mjs`):

```
metadata.json
rotations/<dir>.png                                         (S × S, S = source canvas)
animations/animating-<uuid>/<dir>/frame_NNN.png             (S × S each)
```

`metadata.json` has a `frames.animations[<anim_id>][<dir>]` map of frame paths. Exports since the 2026-09 schema bump nest `character` and `frames` under `states[0]`; the assembler reads both shapes. Select walk and idle by explicit exported animation ID, never by frame count.

## Parameter reference

Exact enums and ranges. Source: `https://api.pixellab.ai/v2/llms.txt` and the `docs/options/*` pages, verified 2026-04-27; MCP enums rechecked against the mounted server's schemas on 2026-09-27. MCP enums differ per tool, so read the tool's schema before a call.

| Parameter | Values / range | Notes |
| --- | --- | --- |
| `outline` | `single color black outline` \| `single color outline` \| `selective outline` \| `lineless` | Strong as param; weak in description. MCP `create_character` accepts all four; MCP `create_isometric_tile`, `create_map_object`, and `create_topdown_tileset` omit `single color black outline`. |
| `shading` | `flat shading` \| `basic shading` \| `medium shading` \| `detailed shading` \| `highly detailed shading` | More shading = more colors used. MCP `create_character` and `create_map_object` stop at `detailed shading`. |
| `detail` | `low detail` \| `medium detail` \| `high detail` / `low detail` \| `medium detail` \| `highly detailed` | Split by tool: MCP `create_character` and `create_map_object` take `'high detail'`; MCP `create_isometric_tile`, `create_topdown_tileset`, and REST `create-image-pixflux` take `'highly detailed'` (pixflux 422-verified 2026-07-17). |
| `view` | `side` \| `low top-down` \| `high top-down` | ClaudeVille uses `low top-down`. |
| `tile_view` (tiles_pro) | `top-down` \| `high top-down` \| `low top-down` \| `side` | `top-down` = no depth, `low top-down` ≈ 30%. |
| `tile_shape` (MCP isometric tile; REST `isometric_tile_shape`) | `thin tile` (~10%) \| `thick tile` (~25%) \| `block` (~50%) | Floor rings and overlays need `thin tile`. |
| `tile_type` (tiles_pro) | `hex` \| `hex_pointy` \| `isometric` \| `octagon` \| `square_topdown` | Default `isometric`. |
| `transition_size` (tilesets) | 0.0 \| 0.25 \| 0.5 \| 1.0 | Standard mode: up to 0.5 = 16 tiles; 1.0 = full transition (25 tiles). Pro mode returns 25 tiles from 0.5. |
| `text_guidance_scale` | 1.0 – 20.0, default 8.0 | Higher = more literal; over-saturation past ~12. |
| `init_image_strength` | 1 – 999 | 0–300 rough color, 300–400 rough shape, 400–600 medium, 600–900 detailed (use when refining nearly-finished art). |
| `seed` | integer; 0 = random | Reuse a seed to get a near-identical regeneration. |
| `no_background` | bool | Transparent output. Saying "transparent background" in the prompt is redundant. |
| `mode` (`create_character`) | `standard` (1 gen) \| `pro` (20–40 gens) \| `v3` (2–9 gens) | Pro ignores outline/shading/detail/proportions/text_guidance_scale; v3 ignores shading/proportions/text_guidance_scale. Pro and v3 are always 8 directions. |
| `mode` (`animate_character`) | `template` (1 gen/dir) \| `skeleton-v3` (2–4 gen/dir, beta) \| `v3` (custom from `action_description`, `frame_count` 4–16) \| `pixminimax` (per-facing custom animation from `initial_pose` + `subject_description`) \| `pro` (20–40 gen/dir; frame count fixed by size, 4 frames above 64 px) | Auto-detected: template if `template_animation_id` provided, else v3. |
| `direction` (camera) | `north` \| `north-east` \| `east` \| `south-east` \| `south` \| `south-west` \| `west` \| `north-west` | Weak guidance; pair with init image for reliability. |

## Animation templates

Humanoid `template_animation_id` values are enumerated in the MCP `animate_character` schema (rechecked 2026-09-27); quadruped templates vary by body template, so read them from `get_character`. The groups below are a subset.

| Group | Templates | ClaudeVille usage |
| --- | --- | --- |
| Idle | `breathing-idle`, `fight-stance-idle-8-frames` | `breathing-idle` active (rows 6–9 in character sheet) |
| Walk / run | `walking-4-frames`, `walking-6-frames`, `walking-8-frames`, `crouched-walking`, `running-4-frames`, `running-6-frames`, `running-8-frames` | `walking-6-frames` active (base-sheet rows 0–5); `running-6-frames` active for the `run` action-strip group on all 46 characters (8 directions × 6 frames) |
| Strike | `cross-punch`, `lead-jab`, `high-kick`, `roundhouse-kick`, `fireball`, `throw-object` | unused |
| Work | `picking-up`, `pushing`, `pull-heavy-object`, `drinking` | unused |
| Acrobatic | `backflip`, `front-flip`, `running-jump`, `two-footed-jump` | unused |

`animate_character` modes:

- `template` — skeleton-based from `template_animation_id`, 1 generation per direction, fastest path. **Default for ClaudeVille base-sheet walk and idle.**
- `skeleton-v3` — the same template posed onto the character by the skeleton video model; steadier identity, 2–4 generations per direction, beta, Tier 1 or higher.
- `v3` — custom animation from `action_description` text + `frame_count` (4–16, even). ClaudeVille action strips use it (`scripts/sprites/generate-action-strip.mjs`).
- `pixminimax` — per-facing custom animation from `initial_pose` + `subject_description` (and `frame_count`); keeps a held staff or prop in hand better than v3 on robed/prop-holding rigs. ClaudeVille stages chosen frames with `scripts/sprites/stage-animation-strip.mjs`.
- `pro` — generates directions sequentially using completed sides as reference, 20–40 generations per direction, highest quality; requires a cost confirmation call.

## Style anchor and prompt building

The `manifest.yaml` `style.anchor` field is the intended source of truth for generation prompt tone. Use it when making MCP calls manually or writing new generators, and do not duplicate its content into per-asset prompts.

`scripts/sprites/bake-manifest.mjs` combines the manifest’s `style.anchor` with each subject-only prompt and reads target dimensions from the manifest.

**Encode in the prompt (description):**

- Subject identity: who or what this is.
- Distinctive accessories or props.
- Color cues that must override the palette ("amber robe", not just "robe").
- Silhouette intent: "tall reads from far zoom", "square stocky stance".
- Negative cues only when the model has a known failure mode for that asset.

**Encode as parameters (do not also put in the description):**

- `outline`, `shading`, `detail` — strong when set as params, weak when in description.
- `view`, `direction`, `isometric` — same.
- `no_background` — sets transparency. Saying "transparent background" in the description is redundant.

Watch for redundancy: passing `view: 'low top-down'` together with `'low top-down isometric view'` in the description over-weights the cue and can saturate the result. Pick one channel for each concept.

Keep negative descriptions short and concrete: `"no text, no logo, no UI"` works; long lists of forbidden things can pull the model in unexpected directions.

## Pitfalls

1. **Character frames are not always padded.** Older `create_character` exports padded ~40% (a 64 px request returned ~90×90); pro mode now returns exactly the requested `size`. `generate-character-mcp.mjs` crops or pads to 92×92 accordingly. Do not substitute engine `size` for manifest `generationSize`; the fields have different contracts.
2. **Isometric tiles cap at 64 px.** Above 64 px you must use REST `create-image-pixflux` or MCP `create_map_object` (32–400 px, but not the isometric tile model).
3. **Tile sizes <24 px give weaker results** even though 16 is allowed. Prefer 32+ for production assets.
4. **`'highly detailed'` is mandatory for REST pixflux `detail`.** The pixflux endpoint 422s on `'high detail'` (verified 2026-07-17); MCP `create_character` and `create_map_object` take `'high detail'` instead. `scripts/sprites/pixellab-rest.mjs` passes the pixflux-canonical string.
5. **Background bleed.** REST `create-image-pixflux` with `no_background: true` can return near-transparent gray pixels at edges. `keyOutEdgeBackground` in `scripts/sprites/pixellab-rest.mjs` clears the connected matte and trims the alpha fringe. `key-out-bg.mjs --dark` uses a tighter tolerance for near-black mattes.
6. **MCP returns a job; REST `pixflux` returns the image.** Plan async polling for MCP and synchronous handling for REST. Don't mix patterns.
7. **`tile_shape` defaults to `block`.** That gives ~50% canvas height of "depth" and clips small icons. For overlays and floor rings, pass `thin tile` explicitly.
8. **Direction set must match across `create_character` and `animate_character`.** If create was 8-directional, animate must request the same 8 directions, or the sheet is incomplete.
9. **Cache busting / `assetVersion` policy.** Bump `style.assetVersion` in `manifest.yaml` only when PNGs on disk actually change. Manifest-only edits (prompts, `# NOTE:` comments, anchors, palette tweaks that don't touch images) must not bump it — every bump invalidates the browser cache for all sprites. Browsers cache aggressively; agents should never claim "the change is live" without confirming the version bump.
10. **Response wrapper shape varies.** The API standard wrapper is `{ success, data, error, usage }`, but some endpoints return image data at top level while others put it under `data`. `pixflux()` in `scripts/sprites/pixellab-rest.mjs` handles common variants with the fallback chain `json?.image || json?.data?.image || json?.images?.[0] || json?.data?.images?.[0]`. Re-use that pattern for new REST callers.

## Existing repo scripts

| Script | Path used | Authentication | When to invoke |
| --- | --- | --- | --- |
| `scripts/sprites/bake-manifest.mjs` | REST `/v2/create-image-pixflux` | `.dev.vars` → `PIXELLAB_API_TOKEN` or `PIXELLAB_AUTHORIZATION` | Manifest-driven bulk bake (prompt/dims/path from `manifest.yaml`, building-layer addressing via `building.<id>.<layer>`, raw cache in `output/pixellab-cache/bake/`). The supported rebake path for props/veg/overlays/layers/atmosphere. |
| `scripts/sprites/pixellab-rest.mjs` | shared module | same | Shared pixflux call + edge-background key-out + token read for bake scripts; do not copy/paste these into new scripts. |
| `scripts/sprites/contact-sheet.mjs` | None (filesystem) | n/a | One montage PNG per sprite family in `output/sprite-contact-sheets/` for bake-review evidence. |
| `scripts/sprites/key-out-bg.mjs` | None (filesystem) | n/a | Key out PNG mattes in place or with `--raw` and `--out`. Use `--dark` for near-black mattes. |
| `scripts/sprites/generate-character-mcp.mjs` | MCP ZIP assembly only (you call MCP first) | Inherits from MCP server (token in MCP config) | After `mcp__pixellab__create_character` + `animate_character` complete, to assemble into the 736×920 sheet. |
| `scripts/sprites/generate-action-strip.mjs` | REST `/characters/animations` (`mode: v3`, one named group at a time) | `.dev.vars` → `PIXELLAB_API_TOKEN` or `PIXELLAB_AUTHORIZATION` | Quote with `--plan`; generate and assemble v3 action-strip groups into `characters/<id>/actions.png` (`--assemble-only` re-assembles from cache without spending). |
| `scripts/sprites/generate-pose-strip.mjs` | REST `/animate-with-skeleton-v3`, `/estimate-skeleton`, and `/characters/animations` (`template`/`skeleton-v3`) | same | Stage work/wait/sit/run pose groups (`--groups`, `--clip`, `--plan`, `--assemble-only`, `--seat-front`); writes only staged candidates, never the manifest or shipped strip. |
| `scripts/sprites/stage-animation-strip.mjs` | REST readback only (the animation was requested beforehand through MCP) | same | Stage chosen frames from an existing v3, pixminimax, or template rig animation (`--animation`, `--frames`, `--directions`, `--seat`) into an action-strip group stage; merges facings and spends nothing. |
| `scripts/sprites/assemble-action-strip.mjs` | None (filesystem) | n/a | Single writer of `characters/<id>/actions.png`; merges shipped groups with pose/sit stages, prints the manifest `actionStrip` record, and pairs with `feet-audit.mjs`. |
| `scripts/sprites/feet-audit.mjs` | None (filesystem) | n/a | V7 feet, detached-fragment, identity, wait-clearance, and run-gait (`flicker`) audit for staged and shipped strips (`--strip`, `--groups`, `--contact-sheet`). Checks all eight directions by default. Use `--directions` to narrow a review. |
| `scripts/sprites/measure-wrists.mjs` | REST `/estimate-skeleton` | same | Propose `claudeville/assets/sprites/characters/anchors.json` (`models[id].wristR`, read by `CodexWeaponPose.js`) wrist tables from the base sheet or `--strip-group=run` (`models[id].wristR.<group>`), cached by cell hash; review the overlay before pasting. |
| `scripts/sprites/finish-nb3.mjs` | None (filesystem) | n/a | Deterministic Nano Banana 3 post-processor and canvas-prep baker: modes `sprite`, `overlay`, `portrait`, `action-strip`, `vegetation`, `fauna-sheet`, `medallion`, `nine-slice`, `horizon-band`; `--prepare-canvas=edit\|quad-sheet`. |
| `scripts/sprites/bake-photometric-surface.mjs` | None (filesystem, pure Node) | n/a | Solve four cardinal NB3 clay relights into a tracked `.relief.png` master (`--base`, `--left`, `--right`, `--top`, `--bottom`, `--out-relief`) and optionally bake `surface-v1`/preview. |
| `scripts/sprites/bake-depth-channels.mjs` | None (filesystem) | n/a | Deterministic WebGPU `surface-v1` baker (16-bit height + oct64 normal + curvature/AO, plus relief materials) for buildings and `PHOTOMETRIC_STANDING_TARGETS`; `--check`, `--id`, `--out`. |
| `scripts/sprites/bake-surface-channel.mjs` | None (filesystem) | n/a | Author landmark `base.occluder.png` surface-code sidecars (face + height); `--check` verifies on-disk bytes. |
| `scripts/sprites/bake-harbor-hulls.mjs` | PixelLab REST pixflux / `generate-8-rotations-v3` for `generate`/`rotate`; filesystem for `legacy`/`author`/`rebake`/`normalize`/`composite`/`sheet`/`flowercart` | same | Author and rebake Harbor rolled hull strips, two-view SW/NW directional strips, mastheads, and emissive lamp sidecars. |
| `scripts/sprites/art-analyze.mjs` | None (filesystem) | n/a | Offline art analyzer and ratcheted `art:gate` over manifest sprites and terrain PNGs; `--json`, `--ids`, `--flagged`, `--gate`, `--update-budget`; budget in `scripts/sprites/art-budget.json`. |
| `scripts/sprites/manifest-validator.mjs` | None (filesystem) | n/a | After any sprite change. `npm run sprites:validate`. Fails on unreferenced runtime IDs outside the allowlist and wrong character sheet, portrait, building base or equipment dimensions. Cube heuristics and dimension checks for props, vegetation, accessories, status overlays, bridges and non-base building layers are advisory. |

## Smoke recipes

### MCP isometric tile

```text
1. mcp__pixellab__create_isometric_tile(
     description="<style anchor>, <subject>",
     size=32,
     tile_shape="thin tile",
     outline="single color outline",
     shading="medium shading",
     detail="highly detailed",
   )
   → returns tile_id
2. Poll mcp__pixellab__get_isometric_tile(tile_id) until ready (or block on mcp__pixellab__wait_for_jobs)
3. curl --fail -o claudeville/assets/sprites/.../<id>.png "<image_url_from_response>"
4. file <path>   # confirm PNG dimensions
5. npm run sprites:validate
```

### MCP character bake

The copyable character recipe is maintained once in [Add One Character](../scripts/sprites/generate.md#add-one-character). This reference retains the parameter enums above and the async lifecycle details needed to diagnose MCP calls.

### REST pixflux

```bash
curl --fail -X POST https://api.pixellab.ai/v2/create-image-pixflux \
  -H "Authorization: Bearer $PIXELLAB_API_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "description": "<style anchor>, <subject>",
    "image_size": {"width": 96, "height": 96},
    "no_background": true,
    "isometric": true,
    "view": "low top-down",
    "outline": "single color black outline",
    "shading": "medium shading",
    "detail": "highly detailed",
    "seed": 12345
  }' | jq -r '.image.base64 // .data.image.base64' | base64 -d > out.png
```

For edge-colour cleanup, use `node scripts/sprites/key-out-bg.mjs out.png`.

### Directional harbor hull (two authored views)

The 2026-10-15 fleet (manifest `prop.harborShip.*`, provenance item `5.1+5.6`) used this route: one generated view per class, one cheap rotation for the second, mirrors for the other two.

```text
1. mcp__pixellab__create_1_direction_object: bow lower-left (SW), true 2:1 isometric, style image = a crop
   of building.harbor (quay, crane, pier) plus building.tavern's slate; pick on the candidate board.
2. mcp__pixellab__create_object_pro_flash with the picked object as source (rotation only, about
   1 generation): returns the other views. Their direction names do not map to the village's
   diagonals consistently (the galleon's SW was 'south', the dreadnought's 'east'), so pick the SW and
   NW frames by eye and record the mapping in provenance.rotation.
3. node scripts/sprites/bake-harbor-hulls.mjs author <key> sw.png --nw nw.png
4. node scripts/sprites/bake-harbor-hulls.mjs normalize <key> --directions 2   # prints the mastheads
5. Manifest: directions: [sw, nw], frames: 10, bowFacing: west, mastheads: { sw, nw }; update the
   tier's screenWidth in HarborLayout.js if the frame width changed.
6. npm run sprites:validate; node --test scripts/tests/harbor-motion-directions.test.mjs scripts/tests/harbor-water-bounds.test.mjs
```

The runtime mirrors SW and NW for SE and NE by texel copy. Every fleet hull—both class hulls and the `stack5`..`stack50` titan stacks—authors both SW and NW views (10-frame strips with 10-frame emissive lamp sidecars); existing SW strips can add an NW half without touching SW art via `author <key> live --nw nw.png` and `normalize <key> --views nw`.

## Known issues / TODO

- Character bakes still need the ZIP fetched and assembled by hand once `get_character` reports every animation complete; MCP `wait_for_jobs` removes the sleep-and-poll loop but not the download/assembly step.
- The `detail` enum for REST pixflux is 422-verified (2026-07-17): `low detail` / `medium detail` / **`highly detailed`** — `high detail` is rejected by `create-image-pixflux`. `scripts/sprites/pixellab-rest.mjs` passes the canonical string.
- ~~No automated check that on-disk PNG dimensions match the manifest `size` field.~~ `manifest-validator.mjs` now warns on dimension drift, block-cube fill ratios, and unreferenced ids.

## Glossary

- **PixFlux** — primary text-to-image model, larger canvases up to 400×400, weak text-guidance.
- **BitForge** — small-medium image model (max 200 px) with style-transfer support.
- **Pixen** — newer image model, default `highly detailed` detail level.
- **Wang tileset** — 16- or 25-tile arrangement that connects in any direction. Output of `create_topdown_tileset` and `create_sidescroller_tileset`.
- **Dual-grid 15-tileset** — alternative tileset packing exposed by `create-tileset`.
- **Oblique projection** — non-isometric angled projection (Tibia-style); not used in ClaudeVille.
- **Isometric (PixelLab semantics)** — true isometric (120° axes); set `view: 'low top-down', isometric: true` for the ClaudeVille look.
- **Tier 1 / Pixel Apprentice** — dated 2026-09-05 observation: 2,000 monthly generations. Check `/v2/balance` before any bake; never assume a standing remaining balance.
