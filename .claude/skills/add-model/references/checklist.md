# Definitive model-change tracks

Choose one track. The canonical data change is always a row or default in `claudeville/src/config/models.json`, followed by `npm run models:generate`; never edit generated output directly.

## Existing sprite

Required files:

- `claudeville/src/config/models.json` — add one ordered model row; put all aliases in that row's `match` array.
- `claudeville/src/config/models.generated.js` — regenerated output.
- `scripts/adapters/fixtures/<provider>/...` — add the smallest observed-model fixture when that provider has a fixture directory.
- `CHANGELOG.md` — for a shipped release, record identity, pricing source/revision, context, aliases, sprite reuse, and fallback behavior.

Conditional files:

- `claudeville/adapters/<provider>.js` — only if the adapter does not preserve the observed model string.
- Focused `scripts/tests/*.test.mjs` — only for behavior not covered by registry completeness and resolver parity.
- `claudeville/src/presentation/shared/ModelVisualIdentity.js` — only for a new `modelClass` needing bespoke effort/equipment policy; update `EFFORT_ACCESSORIES`, `EFFORT_FLOOR_RINGS`, `CODEX_EQUIPMENT_BY_CLASS` (class → equipment key), or related class-keyed tables.
- `scripts/tests/fixtures/identity-palette-parity.json` — update the parity digest (`scripts/tests/identity-palette-parity.test.mjs`) whenever model visual identity or palette-key resolution changes.
- `claudeville/src/application/ChronicleStoryCompiler.js` — only for a new sprite base needing a bespoke archetype in `ARCHETYPE_BY_SPRITE_BASE`.
- `claudeville/src/presentation/shared/AvatarCanvas.js` — only when the new class needs a distinct procedural fallback in `_drawModelInsignia`.
- `claudeville/src/presentation/character-mode/CodexEquipmentRenderer.js` — only for new Codex equipment assets or class mapping: update `CODEX_EQUIPMENT_BY_CLASS` and `CODEX_WEAPON_ASSETS` (asset id, pose, anchor, scale, hands).
- `claudeville/src/presentation/character-mode/AgentSprite.js` — only for `_runtimeCodexEquipment` wiring (delegates to `CodexEquipmentRenderer.js`), baked-weapon cleanup, or tier-specific effects; it re-exports `CODEX_WEAPON_ASSETS`.

## New sprite

All existing-sprite files above, plus:

- `claudeville/assets/sprites/manifest.yaml` — add the `characters` entry (including `animationGroups`, portrait fields, and `actionStrip`) and bump `style.assetVersion` only when PNG bytes change.
- `claudeville/assets/sprites/characters/<spriteId>/sheet.png` — required 736x920 character sheet.
- `claudeville/assets/sprites/characters/<spriteId>/portrait.png`, `portrait.alert.png`, `portrait.celebrate.png` — reactive 64x64 binary-alpha portrait trio declared as `portrait`, `portraitAlert`, `portraitCelebrate` (v0.76 roster parity; finish with `finish-nb3.mjs --mode=portrait`), plus `portraitCrop` and optional `portraitFace` for avatar framing.
- `claudeville/assets/sprites/characters/<spriteId>/actions.png` — action strip declared as `actionStrip`; include the 8-direction, 6-frame `run` group (`running-6-frames` template; v0.76 roster parity) and the documented work/expression groups.
- Optional declared sidecars beside `sheet.png`, `manifest.palettes` in `manifest.yaml`, `claudeville/assets/sprites/characters/anchors.json` (`models[id].wristR` + `CodexWeaponPose.js` for Codex/Astra bodies), `scripts/sprites/author-roster-channels.mjs`, and atlas outputs/config — only as described in [sprites.md](sprites.md).

## Pricing-only refresh

Required files:

- `claudeville/src/config/models.json` — update affected model pricing or provider `defaults`, and the registry revision.
- `claudeville/src/config/models.generated.js` — regenerated output.
- `docs/design-decisions.md` — update pricing rationale, source, and verification date.
- `docs/troubleshooting.md` — update the documented model list when it changes.
- `CHANGELOG.md` — for a shipped release, record affected rates, source, revision, and fallback behavior.

Conditional files:

- Focused `scripts/tests/*.test.mjs` whose assertions intentionally pin a rate or revision.
- `package.json` and `claudeville/index.html` only while preparing the versioned push.
