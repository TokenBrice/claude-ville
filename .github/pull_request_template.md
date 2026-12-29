## What changed and why

-

## Validation

- Commands run and results:
- Checks skipped and why:
- Pre-existing failures, if any:

## Visual evidence (if applicable)

For UI or canvas changes, include screenshots and console evidence from `npm run verify:render`, plus your World and Dashboard checks on the maintained local server. Mention the viewport, layout (desktop `/`, mobile `/m/` or Village Strip `/strip/`), and selection behavior you checked. Remove this section for changes without a visual effect.

## Release (release PRs only)

Remove this section for ordinary contributions. Release PRs must pass `npm run gate:release` (which runs `release:verify`, `validate:full`, `sprites:check-bakers`, `art:gate`, and `visual:gate`; report results above). Publication follows [CONTRIBUTING.md](https://github.com/TokenBrice/claude-ville/blob/main/CONTRIBUTING.md#releases) only when explicitly requested, after `main` CI is green on the release commit (`tag-parity` enforces this on tag push). Do not create a tag or GitHub release as part of an ordinary pull request.

## Notes

Do not include provider logs, tokens, private paths, or screenshots with secrets.
