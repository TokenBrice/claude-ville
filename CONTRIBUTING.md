# Contributing To ClaudeVille

ClaudeVille is a local-first dashboard for watching AI coding CLI sessions. Small, focused changes are easiest to review and keep the village stable.

## Good Contribution Lanes

- Provider adapter fixes (Claude Code, Codex CLI, Google Antigravity, Gemini CLI, Grok CLI, Kimi, OpenCode, OMP, DeepSeek MCP, GLM MCP) with redacted fixtures under `scripts/adapters/fixtures/` or clear reproduction notes.
- Documentation fixes, setup notes, and API examples.
- World, Dashboard, and sprite visual fixes with screenshots.
- Sound fixes (Signals and Town band presets) with `npm run audio:probe` results.
- Focused UI quality improvements that preserve the current design language.
- New provider proposals after the data source, privacy boundary, and maintenance cost are clear.

Feature ideas usually work best in [GitHub Discussions](https://github.com/TokenBrice/claude-ville/discussions) before implementation.

## Before Editing

1. Read [AGENTS.md](AGENTS.md) for repo workflow, validation, git hygiene, and the desktop and mobile layout boundaries.
2. Read the nearest area README for the files you plan to touch.
3. Keep provider session files read-only. ClaudeVille observes local CLI logs; it must not mutate them.
4. Keep changes narrow. Avoid unrelated refactors, generated churn, and formatting sweeps.
5. Include screenshots for World, Dashboard, or visual asset changes.

## Local Setup

Use Node.js 22.13.0 or newer and Git:

```bash
git clone https://github.com/TokenBrice/claude-ville.git
cd claude-ville
npm run dev
```

Open [localhost:4000](http://localhost:4000). To explore without live CLI sessions, use the [built-in simulator](http://localhost:4000/?sim=1).

The runtime does not need installed packages. For development checks, install the locked dev dependencies:

```bash
npm ci
```

Browser checks such as `verify:browser` and `audio:probe` also need Playwright's Chromium:

```bash
npx playwright install chromium
```

The [CI workflow](.github/workflows/ci.yml) splits checks across four jobs: `static-and-assets` runs once on the minimum supported Node (`22.13.0`) for models, P3 variants, architecture, theme tokens, exports, artifacts, vendored YAML, sprite validators/bakers, `art:gate`, browser-free `visual:gate` (golden integrity), world validators, and `release:verify`; `runtime` runs across Node `22.13.0`, `22.x`, `24.x`, and `26.x` for syntax, git-event and adapter fixtures, unit and integration tests, `verify:server`, and runtime smokes; `browser-boot` runs `npm run verify:render -- --boot` on Node `22.x` (`ubuntu-24.04`) to boot World, Dashboard, panel, and Village Strip on Canvas; and `tag-parity` runs on `v*` tags to verify green `main` CI on the tagged commit, tag/version parity, and `release:verify`.

## Validation

Match validation to what changed. Common checks:

```bash
npm run test:focused
npm run validate:quick
npm run validate:full
npm run verify:architecture
npm run verify:server
npm run verify:render
npm run verify:browser
npm run truth:check
npm run smoke:cold-load
```

`verify:browser` runs `verify:render`, a short lifecycle leak check and the GPU emission check. `truth:check` compares the adapters with your own CLI logs, and `smoke:cold-load` times a cold World load on a hardware GPU. All three are local.

For UI or canvas changes, keep the screenshot and console evidence from `verify:render`, then use the operator-maintained server for visual judgment in World and Dashboard modes. Sound changes also need `npm run verify:render -- --sound` and `npm run audio:probe`, a local gate that CI does not run. The canonical routing table is in [`AGENTS.md`](AGENTS.md#validation).

## Pull Requests

- Explain the user-visible change and why it is needed.
- Link related issues or discussions.
- List focused validation commands and any checks you skipped.
- Include screenshots for visual changes.
- Do not include provider logs, API keys, tokens, private paths, or screenshots with secrets.

## Remotes

- `origin` is the working fork: `https://github.com/TokenBrice/claude-ville.git` (fetch and push).
- Maintainers may optionally add `upstream` as fetch-only: `https://github.com/honorstudio/claude-ville.git`. It is not present by default.
- Do not change remotes, branches, or the fork workflow unless the task explicitly requires it.

## Releases

Choose the changelog tier and header grammar from [`AGENTS.md`](AGENTS.md#changelog). Named releases use short medieval/RPG village names; hotfixes have no name. The release helper validates that the top entry is well-formed, synchronizes the package and UI versions, and prints the publication command:

```bash
npm run release:check -- <version>
npm run release:prepare -- <version> --write
npm run gate:release
npm run verify:browser
npm run truth:check
npm run smoke:cold-load
```

`gate:release` runs every browser-free CI gate in order (`release:verify`, `validate:full`, `sprites:check-bakers`, `art:gate`, and `visual:gate`). The last three commands are local checks on the release machine; an exit 2 from `smoke:cold-load` means no GPU, so nothing was measured.

When publication is explicitly requested:

1. Commit the release files, push `main`, and wait for `main` CI to turn green before creating or pushing the tag (enforced by CI's `tag-parity` job).
2. From the clean tree at the green release commit, create the annotated tag with `npm run release:prepare -- <version> --tag`. Push `v<version>` to `origin` first so the GitHub release uses that exact tag.
3. Run the exact `gh release create` command printed by the helper, adding `-R TokenBrice/claude-ville` if `gh` resolves a different default repository. Its notes file contains the top `CHANGELOG.md` section verbatim.
4. When backfilling an older version, add `--latest=false` so the newest release remains marked Latest.
5. Verify the remote tag and GitHub release. Every pushed version must have both; no gaps (v0.20.0 was once pushed without one).

The Claude Code release router at [`.claude/skills/release/SKILL.md`](.claude/skills/release/SKILL.md) carries the same safe sequencing and never authorizes publication on its own.
