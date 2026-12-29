# Documentation

ClaudeVille documentation stays current, task-oriented, and close to the code it governs. Plans, research, and raw proofs live in the gitignored local `agents/` scratch folder and are never committed.

## Start Here

1. Read the root `README.md` for product shape and quick start.
2. Read `AGENTS.md` or `CLAUDE.md` for shared-checkout rules and validation routing.
3. Read `claudeville/CLAUDE.md` for runtime ownership and invariants.
4. Use the catalog below to find the authoritative contract, runbook, checklist, or reference.

## Documentation Catalog

| Document | Status | Classification | Purpose |
| --- | --- | --- | --- |
| [`docs/README.md`](README.md) | Current | Reference | Indexes maintained documentation and routes contributors to owner-level guidance. |
| [`docs/agent-provider-addition.md`](agent-provider-addition.md) | Current | Runbook | Adds providers or model-registry rows, including fixture and validation routes. |
| [`docs/building-style-contract.md`](building-style-contract.md) | Current | Contract | Defines building silhouette, material, palette, lighting, and landmark-quality rules. |
| [`docs/changelog-archive.md`](changelog-archive.md) | Historical | Reference | Archived release notes for `v0.1.0`–`v0.69.x`; active release entries live in `CHANGELOG.md`. |
| [`docs/design-decisions.md`](design-decisions.md) | Current | Reference | Records load-bearing architecture decisions, rationale, and change obligations. |
| [`docs/local-api.md`](local-api.md) | Current | Reference | Local HTTP endpoints, hook ingestion, and WebSocket updates. |
| [`docs/material-channel-contract.md`](material-channel-contract.md) | Current | Contract | Defines semantic drawables, material channels, sidecars, atlases, and deterministic defaults. |
| [`docs/medium-contract.md`](medium-contract.md) | Current | Contract | Defines the nine single-hand pixel-art rules across terrain, water, props, foliage, weather, light, and chrome, plus starred `art:gate` checks. |
| [`docs/motion-budget.md`](motion-budget.md) | Current | Contract | Defines animation allocation gates, pulse bands, and reduced-motion fallbacks. |
| [`docs/pixellab-reference.md`](pixellab-reference.md) | Current | Reference | Covers PixelLab capabilities, parameters, lifecycle, and API pitfalls; the generation runbook remains under `scripts/sprites/`. |
| [`docs/rendering-baselines.md`](rendering-baselines.md) | Current | Reference | Defines deterministic renderer evidence, capture metadata, scenario matrix, and performance comparisons. |
| [`docs/three-waters.md`](three-waters.md) | Historical | Art direction | Records the five Three Waters milestones, terrain and room contracts, and visual checks. |
| [`docs/troubleshooting.md`](troubleshooting.md) | Current | Runbook | Diagnoses first-hour setup, providers, APIs, graphics, sound, sprite tooling, and opt-in hook ingestion. |
| [`docs/visual-experience-crafting.md`](visual-experience-crafting.md) | Current | Reference | Explains how to adapt ClaudeVille's world-metaphor method to other domains. |
| [`docs/world-visual-qa-checklist.md`](world-visual-qa-checklist.md) | Current | Checklist | Reviews deterministic World scenes, visual hierarchy, effects, materials, and regressions. |

## Choosing Your Zoom

Use the wheel or `+`/`-` to change camera zoom. For the canonical DPR zoom ladder, shot scales, and automatic framing thresholds, see [`character-mode/docs/camera.md`](../claudeville/src/presentation/character-mode/docs/camera.md).

## Workflow Index

| Workflow | Authoritative route |
| --- | --- |
| Hobotnica bridge | [Telemetry, authentication and focus](local-api.md#hobotnica-bridge) |
| Illuminated Chronicle | [Opt-in Gemini key, scene details and local plates](local-api.md#chronicle-illuminator-opt-in-local-byok) |
| Swarm benchmark | Run `npm run world:benchmark-fps -- --mode=live-parity` (or `node scripts/smoke/world-fps-benchmark.mjs --mode=live-parity`) on hardware WebGPU. |
| Optional swarm capture | Run `npm run visual:capture -- --out=<dir> --scenarios=dense-100-night-frontier` for the 00:49 pose outside the default references. |
| Hook ingestion | [Permission prompts are inferred or arrive late](troubleshooting.md#permission-prompts-are-inferred-or-arrive-late) documents the payload schema and opt-in Claude Code dogfood setup. |
| Sound | [Sound does not come back](troubleshooting.md#sound-does-not-come-back) diagnoses the sound control; audio changes are gated locally by `npm run audio:probe` ([`scripts/audio/README.md`](../scripts/audio/README.md)), with decisions in [`design-decisions.md`](design-decisions.md). |
| Screenshot capture | Run `npm run verify:render` for UI screenshot and console evidence. On a hardware WebGPU host, run `npm run visual:capture -- --out=<dir>` and `npm run visual:gate -- --candidate-dir <dir>` to compare the frozen world frames against the goldens. For README images, follow the [GitHub image capture guide](assets/github/README.md): `node scripts/world/capture-marketing.mjs --write` uses the maintained server on port 4000 and a hardware GPU; without `--write` it writes previews to `output/playwright/`. |
| Adapter fixtures | Add redacted synthetic transcripts under `scripts/adapters/fixtures/<provider>/` following its [README](../scripts/adapters/fixtures/README.md); `npm run check:adapter-fixtures` runs the adapter contract. |
| Releases | [`CONTRIBUTING.md`](../CONTRIBUTING.md#releases) and [`.claude/skills/release/SKILL.md`](../.claude/skills/release/SKILL.md); `scripts/release/prepare.mjs` owns changelog grammar and version edits. |
| Sprite generation | Follow [`scripts/sprites/generate.md`](../scripts/sprites/generate.md); use the PixelLab reference only for tool/API specifics. |

## Documentation Rules

- Prefer one maintained authority. Code-owner detail belongs in the nearest README; project-wide decisions belong in the relevant contract or decision record.
- Keep runbooks executable: name exact commands, symptoms, and files. Remove stale line references.
- Keep large proofs and screenshots out of `docs/`; keep them in local `agents/` or `output/` scratch. The README images in `docs/assets/github/` are the only committed screenshots here.
- Use English for edited documentation and UI copy.
- Validate structure and links with `npm run verify:architecture`; `npm run check:artifacts` keeps `agents/` scratch out of the repository.

## Related Owner Docs

| Location | Purpose |
| --- | --- |
| [`README.md`](../README.md) | Operator overview, quick start, providers, privacy, and README screenshots. |
| [`AGENTS.md`](../AGENTS.md) / [`CLAUDE.md`](../CLAUDE.md) | Shared-checkout rules, project map, validation routing, and changelog grammar (`CLAUDE.md` imports `@AGENTS.md`). |
| [`CHANGELOG.md`](../CHANGELOG.md) | Release history, served in-app through `/api/changelog`; the top entry drives `release:check` and `release:verify`. |
| [`PRODUCT.md`](../PRODUCT.md) / [`DESIGN.md`](../DESIGN.md) | Product purpose, audience, and the shared UI design language. |
| [`CONTRIBUTING.md`](../CONTRIBUTING.md) | Contribution lanes, setup, remotes, pull requests, and release publication. |
| [`claudeville/CLAUDE.md`](../claudeville/CLAUDE.md) | Server invariants, model registry, frontend ownership, sprites, and event bus. |
| [`claudeville/adapters/README.md`](../claudeville/adapters/README.md) | Adapter contract and per-provider source formats. |
| [World mode README](../claudeville/src/presentation/character-mode/README.md) | World mode router, file ownership, draw order, selection, and event-bus lifecycle. |
| [World topic docs](../claudeville/src/presentation/character-mode/docs/harbor.md) | Deep subsystem contracts: [`harbor.md`](../claudeville/src/presentation/character-mode/docs/harbor.md), [`coast-water.md`](../claudeville/src/presentation/character-mode/docs/coast-water.md), [`lighting-grade.md`](../claudeville/src/presentation/character-mode/docs/lighting-grade.md), [`agents-motion.md`](../claudeville/src/presentation/character-mode/docs/agents-motion.md), [`camera.md`](../claudeville/src/presentation/character-mode/docs/camera.md), [`gpu-backends.md`](../claudeville/src/presentation/character-mode/docs/gpu-backends.md). |
| [Dashboard mode README](../claudeville/src/presentation/dashboard-mode/README.md) | Card lifecycle, details, and keyboard behavior. |
| [Shared presentation README](../claudeville/src/presentation/shared/README.md) | Shared chrome, Activity Panel, model identity, selection, detail cache, and the sound system. |
| [`scripts/audio/README.md`](../scripts/audio/README.md) | Listening harness and the local `npm run audio:probe` gate. |
| [`scripts/tests/README.md`](../scripts/tests/README.md) | Unit and integration test catalog. |
| [`scripts/smoke/README.md`](../scripts/smoke/README.md) | Smoke and runtime verification catalog with the change-to-check matrix. |
| [`scripts/adapters/fixtures/README.md`](../scripts/adapters/fixtures/README.md) | Synthetic adapter transcript fixtures, redaction rule, and consumers. |
| [`scripts/sprites/generate.md`](../scripts/sprites/generate.md) | Manifest-first sprite generation runbook. |
