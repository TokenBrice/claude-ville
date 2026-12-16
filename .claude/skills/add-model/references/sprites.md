# Adding a model sprite

Follow the canonical [Add One Character](../../../../scripts/sprites/generate.md#add-one-character) procedure. This page is only the model-specific routing checklist.

1. Add an `agent.*` entry under `characters` in `claudeville/assets/sprites/manifest.yaml` before generation.
2. Set integer `generationSize` from 32 through 128; keep engine `size: 92`. Use the documented unverified default comment only when generation history is unknown.
3. Write the 736x920 PNG to `claudeville/assets/sprites/characters/<spriteId>/sheet.png`.
4. Finish the reactive portrait trio (`portrait.png`, `portrait.alert.png`, `portrait.celebrate.png`) as 64x64 binary-alpha PNGs with `finish-nb3.mjs --mode=portrait --character=<spriteId>`, and declare `portrait`, `portraitAlert`, `portraitCelebrate`, and `portraitCrop` (plus optional `portraitFace`) in the manifest. All 44 current characters ship the trio (v0.76); `manifest-validator.mjs` checks paths, dimensions, and binary alpha.
5. Generate or assemble `claudeville/assets/sprites/characters/<spriteId>/actions.png` and declare its `actionStrip` groups. Include the 8-direction, 6-frame `run` group (`running-6-frames`, all 44 current characters since v0.76) and the documented work/expression groups; stage with `generate-pose-strip.mjs` / `stage-animation-strip.mjs`, audit with `feet-audit.mjs`, and ship through `assemble-action-strip.mjs`.
6. Set the registry row's `spriteId` to that exact manifest ID.
   A body variant (a second authored body for the same model) is listed in the row's optional `spriteVariants` (base `spriteId` first, e.g. `["agent.claude.opus", "agent.claude.opus.b"]`); `getModelVisualIdentity(model, effort, provider, agentId)` then gives each agent one stable body by a hash of its id. Codex variants also need their own `CodexCelestialGrips.js` profile (`node scripts/sprites/measure-wrists.mjs --id=<variant>`); an Astra variant takes its wrist table in `AstraWeaponPose.js` `ASTRA_WRIST_TABLES` instead.
7. Bump manifest `style.assetVersion` only after PNG bytes change.
8. If `materialSidecar`, `emissiveSidecar`, or `occluderSidecar` is declared, add its required PNG. Add a profile in `scripts/sprites/author-roster-channels.mjs` only when that script authors the sidecars.
9. Edit both the manifest palette block and `claudeville/assets/sprites/palettes.yaml` only for a new or changed palette.
10. Change `atlases[].ids` and rebake atlas outputs only when intentionally enrolling the sprite in a reviewed atlas.

Verify with:

```bash
node scripts/sprites/plan.mjs --ids=<spriteId>
file claudeville/assets/sprites/characters/<spriteId>/sheet.png
npm run sprites:audit-refresh
npm run art:gate
node scripts/sprites/contact-sheet.mjs --groups=characters
```

Inspect every direction and representative walk/idle frames as required by the runbook.
