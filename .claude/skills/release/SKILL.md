---
name: release
description: Prepare and publish a ClaudeVille release from CHANGELOG.md. Trigger for version checks, release preparation, tagging, or GitHub releases, including when the operator asks to release, ship, push, or take a change to production. Publishes only on such a request.
---

# Release

## When to use

Use for a named release or hotfix after its changes are ready. `AGENTS.md` Changelog
rules and `CHANGELOG.md` are authoritative. The script owns grammar and version edits;
run `node scripts/release/prepare.mjs --help` for its current contract.

Mutation boundary: edit only the new `CHANGELOG.md` section by hand. The prepare
script may update `package.json`, `package-lock.json`, `claudeville/index.html`, a temp notes file, and,
with `--tag`, a local Git tag.

## Inputs

- Full version (`0.X.Y` named release or `0.X.Y.Z` hotfix).
- A short medieval/RPG name for a named release; hotfixes have no name.
- Operator intent to publish. A request to release, ship, push, deploy, or take a
  change to production is that intent for the whole flow: the agent then pushes
  and creates the GitHub release on its own without asking again. Preparation
  alone (check, version edits) needs no such request; wait for green `main` CI
  before creating any tag.

## Steps

1. Inspect the shared tree: `git status --short`.
2. Choose the tier and prepend the matching `CHANGELOG.md` entry.
3. Validate and preview: `npm run release:check -- <version>`.
4. Apply the version edits and write release notes: `npm run release:prepare -- <version> --write`.
5. Run `npm run gate:release` (which runs every browser-free CI gate: `release:verify`, `validate:full`, `sprites:check-bakers`, `art:gate`, and `visual:gate`).
   - CI runs `visual:gate` in browser-free golden-integrity mode. For a checkout pixel comparison on a real WebGPU host, run `npm run visual:capture -- --out=<dir>` followed by `npm run visual:gate -- --candidate-dir <dir>`.
   - On the release machine, also run `npm run verify:browser` (browser checks), `npm run truth:check` (adapters against real logs) and `npm run smoke:cold-load` (needs a hardware GPU; exit 2 means n/a, not a pass).
   - When the release touches rendering, also run the manual render pins on a WebGPU-capable host: `npm run smoke:webgpu-parity -- --case=git-harbor:12:clear:1` and `npm run smoke:v3-truth -- --renderers=webgl --timelines=partly-noon`. An exit 2 from `smoke:webgpu-parity` means n/a (no WebGPU adapter), not a pass. These stay manual; `gate:release` is browser-free, and CI only boots the app on Canvas.
6. Review status and commit only the intended release files.
7. If publication was requested, push the release commit to `main` and **wait for `main` CI to turn green before creating or pushing any tag**.
8. Only after `main` CI is green on the committed release SHA (enforced by CI's `tag-parity` job), create the local tag from the clean tree: `npm run release:prepare -- <version> --tag`.
9. If publication was requested, push `v<version>`, then run the exact `gh release create` command printed by the script, adding `-R <owner>/<repo>` for the `origin` remote when `gh` resolves a different default repo (this checkout also has an `upstream` remote). Add `--latest=false` when backfilling an older release.
10. Verify the GitHub tag/release and finish with `git status --short`.

## Verification

- `npm run release:verify` confirms the package version, both root lockfile version fields, and the UI version agree with the top changelog entry.
- The printed notes must equal that changelog section verbatim.
- The UI version is always `v<major>.<minor>`.

## Never

- Never hand-edit `package.json`, `package-lock.json`, or `.topbar__version`.
- Never start or stop the maintained server or touch port 4000.
- Never push, invoke `gh`, or create a release unless the operator asked to publish (see Inputs); once they have, do not stop to ask again.
- Never create or push a release tag or create a GitHub release before `main` CI is green on the release commit.
- Never rewrite an existing tag; the script creates only a local annotated tag at HEAD.
