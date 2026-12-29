## Scope

- Work from the repository root (the directory containing this file).
- ClaudeVille is a local, zero-build Node/vanilla-JS dashboard for watching AI coding CLI sessions as a browser village. Do not add a bundler, transpiler, TypeScript, framework, or runtime dependency.
- Desktop first. `/` assumes viewports at least 1280px wide. Do not add breakpoints or responsive shrinking there. The same shell serves `/m/` (`data-cv-profile="mobile"`, `claudeville/css/mobile.css`, `m.webmanifest`) and `/strip/` (`data-cv-profile="strip"`, `claudeville/css/strip.css`, `strip.webmanifest`). Keep each profile's layout in its own stylesheet under its `:root[data-cv-profile="…"]` selector and gate profile-specific JS accordingly. Touch/pen input is generic and must leave mouse behavior unchanged.
- This is a shared checkout. Start with `git status --short`, preserve unrelated edits, and touch only task-owned files. Prefer `rg` and `rg --files` for discovery. Root `.ignore` hides generated, vendored, and historical bulk (`CHANGELOG.md`, golden `meta.json`, sprite atlases and `roster-palettes.json`, `models.generated.js`, `vendor/`, `package-lock.json`) while keeping them Git-tracked; pass `rg --no-ignore` or an explicit path when you need them.
- Use English for new or edited UI copy, docs, comments, and agent-facing text.

The operator starts and maintains the local server with `npm run dev` at `http://localhost:4000`; agents must not start, stop, or touch port 4000. Node `>=22.13.0` is required. The runtime needs no install. Development scripts may require the existing dev dependencies.

## Project Map

| Area | Path | Onboarding doc |
| --- | --- | --- |
| Server / APIs / WebSocket | `claudeville/server.js` + `claudeville/server/` | [`claudeville/CLAUDE.md`](claudeville/CLAUDE.md) |
| Provider adapters | `claudeville/adapters/` + `claudeville/adapters/lib/` | [`adapters/README.md`](claudeville/adapters/README.md) |
| Usage, quota, account | `claudeville/services/` | [`design-decisions.md`](docs/design-decisions.md), [`troubleshooting.md`](docs/troubleshooting.md) |
| Frontend boot | `claudeville/src/presentation/App.js` | [`claudeville/CLAUDE.md`](claudeville/CLAUDE.md) |
| World mode | `claudeville/src/presentation/character-mode/` | [`character-mode/README.md`](claudeville/src/presentation/character-mode/README.md) |
| Dashboard mode | `claudeville/src/presentation/dashboard-mode/` | [`dashboard-mode/README.md`](claudeville/src/presentation/dashboard-mode/README.md) |
| Shared UI | `claudeville/src/presentation/shared/` | [`shared/README.md`](claudeville/src/presentation/shared/README.md) |
| Sound | `claudeville/src/presentation/shared/AmbientAudioController.js` + `claudeville/src/presentation/shared/audio/` | [`shared/README.md`](claudeville/src/presentation/shared/README.md), [`scripts/audio/README.md`](scripts/audio/README.md) |
| Domain / application / config / infra | `claudeville/src/{domain,application,config,infrastructure}/` | [`claudeville/CLAUDE.md`](claudeville/CLAUDE.md) |
| Sprite assets | `claudeville/assets/sprites/` | [`generate.md`](scripts/sprites/generate.md), [`pixellab-reference.md`](docs/pixellab-reference.md) |
| Contributor workflows | `.claude/skills/` (shared via `.agents/skills/`) | `add-model`, `add-provider`, `sprite-character`, `release`, `verify-architecture`, `verify-server`, `verify-ui` |
| Claude Code hooks | `.claude/settings.json` + `scripts/agent-hooks/claude-hook.cjs` | [`troubleshooting.md`](docs/troubleshooting.md#permission-prompts-are-inferred-or-arrive-late) |
| Codex config | `.codex/config.toml` | Project-scoped PixelLab MCP |
| Model registry | `claudeville/src/config/models.json` (+ generated `.js`) | [`.claude/skills/add-model/SKILL.md`](.claude/skills/add-model/SKILL.md) |
| Tests / smoke | `scripts/tests/`, `scripts/smoke/` | [test README](scripts/tests/README.md), [smoke README](scripts/smoke/README.md) |
| CI | `.github/workflows/ci.yml` | Split jobs: `static-and-assets` on Node `22.13.0` (models, P3, architecture, tokens, exports, artifacts, vendor YAML, sprites/bakers, `art:gate`, browser-free `visual:gate`, world validators, `release:verify`), 4-Node `runtime` matrix (`22.13.0`, `22.x`, `24.x`, `26.x`: syntax, git events, fixtures, unit, integration, `verify:server`, runtime smokes), `browser-boot` (Node `22.x`: Canvas boot), and `tag-parity` (enforcing green `main` CI, tag/version match, and `release:verify`) |
| Documentation | `docs/` | [`docs/README.md`](docs/README.md) |

`/agents/` is gitignored local scratch for agent plans, research, and handovers: never commit it, and never link to it from tracked files.

## Validation

Match the command to the change:

| Change | Command |
| --- | --- |
| Focused WIP loop | `npm run test:focused` (runs unit tests, syntax checks, and guards for changed files; preview with `-- --list` or `-- --route`, scope with `-- --for <paths...>` or `-- --since=<ref>`) |
| Models | `npm run models:resolve -- <provider> <model>`; `npm run models:check`; `node --test scripts/tests/model-registry.test.mjs` |
| Anything under `src/` | `npm run verify:render` for screenshot and console evidence (World on WebGPU where there is a GPU, plus a Canvas pass; add `-- --sound` for top-bar or audio changes), then judgment on the maintained server |
| App lifecycle / teardown, GPU emission | `npm run verify:browser` (`verify:render`, a short `browser-lifecycle`, `emission-flight`; local, not in CI) |
| Adapter formats against real logs | `npm run truth:check` (local, read-only; not in CI) |
| World boot / terrain bake time | `npm run smoke:cold-load` (hardware GPU; exit 2 means nothing was measured) |
| Server / adapters | `npm run verify:server` |
| Structure / docs | `npm run verify:architecture` (includes root-doc parity) |
| Agent scratch | `npm run check:artifacts` (`/agents/` stays ignored and untracked) |
| Integration replay | `npm run test:integration` |
| Sprite assets / `manifest.yaml` | `npm run sprites:audit-refresh`; art budget: `npm run art:gate` (ratchets `scripts/sprites/art-budget.json`; CI); visuals: `npm run verify:render` and, on a hardware WebGPU host, `visual:capture` + `visual:gate` |
| World visuals (frozen frames) | `npm run visual:gate` checks tracked golden integrity in CI. On a real WebGPU host, run `npm run visual:capture -- --out=<dir>` then `npm run visual:gate -- --candidate-dir <dir>` for OKLab ΔE and SSIM against `claudeville/visual/golden/`. |
| Swarm (optional, hardware WebGPU) | `npm run world:benchmark-fps -- --mode=live-parity` (or `node scripts/smoke/world-fps-benchmark.mjs --mode=live-parity`). Capture the optional pose with `npm run visual:capture -- --out=<dir> --scenarios=dense-100-night-frontier`. |
| World buildings / terrain config | `npm run world:validate-buildings`; `npm run world:validate-terrain` |
| Sound / audio | `npm run audio:probe` (local gate; not in CI) |
| Broad regression | `npm run validate:quick` (fast); `npm run validate:full` (CI) |
| Release gate | `npm run gate:release` runs every browser-free CI gate (`release:verify`, `validate:full`, `sprites:check-bakers`, `art:gate`, and `visual:gate`); then run `npm run verify:browser`, `npm run truth:check` and `npm run smoke:cold-load` on the release machine. Wait for green `main` CI before tagging (`tag-parity` enforces it). |

Set `CLAUDEVILLE_TEST_TMPDIR` to a writable directory when a sandbox cannot write to its default temp directory. Browser judgment remains manual; `verify:render` automates evidence capture.

## Git Hygiene

- Re-run `git status --short` before editing, committing, or handing off. Preserve unrelated modifications and untracked files; never absorb, revert, stage, or format them.
- Do not run destructive commands such as `git reset --hard`, `git checkout --`, `git restore`, `git clean`, `rm -rf`, stash deletion, bulk formatters, or port-killing commands without explicit approval.
- Do not change remotes, branches, or fork workflow unless asked. Contributor setup and publication details live in [`CONTRIBUTING.md`](CONTRIBUTING.md).
- Claude Code Git Hygiene is guarded (best-effort) by `.claude/settings.json`; Codex relies on its sandbox.

## Changelog

Before pushing a release, prepend `CHANGELOG.md` using this grammar:

| Tier | When | Header syntax |
| --- | --- | --- |
| Named release | New feature or meaningful addition | `## v0.X.Y — *Release Name* · Mon DD, YYYY` |
| Hotfix | Bug fix or tiny patch | `## v0.X.Y.Z · Mon DD, YYYY — Hotfix` |

Versioning rules:

- `0.X.0` — major milestone: new provider, rendering system, or large feature set.
- `0.X.Y` — named minor release: smaller feature or meaningful UX addition.
- `0.X.Y.Z` — hotfix: bug fix or tiny patch with no new behaviour.

Release names should be short, evocative, and medieval/RPG-themed; hotfixes have no name.

Run `npm run release:check -- <version>` to validate the top entry, then `npm run release:prepare -- <version> --write` to sync the versions in `package.json`, `package-lock.json`, and `claudeville/index.html`. The `gate:release` command includes `npm run release:verify`. The tag/GitHub-release steps live in CONTRIBUTING.md and `.claude/skills/release/SKILL.md`.
