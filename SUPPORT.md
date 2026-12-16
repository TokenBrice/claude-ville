# Support

ClaudeVille is a local desktop-first dashboard. Start with the matching runbook before opening an issue.

| Need | Start here |
| --- | --- |
| First-hour setup, provider, API, or graphics issue | [Troubleshooting](docs/troubleshooting.md) |
| Provider paths and supported session stores | [Supported providers](README.md#supported-providers) and [adapter reference](claudeville/adapters/README.md) |
| Add or change a provider/model identity | [Provider and model guide](docs/agent-provider-addition.md) |
| World mode visual QA | [Visual QA checklist](docs/world-visual-qa-checklist.md) |

Use [GitHub Issues](https://github.com/TokenBrice/claude-ville/issues/new/choose) for reproducible bugs, provider parsing problems, docs problems, and focused feature requests. Use [GitHub Discussions](https://github.com/TokenBrice/claude-ville/discussions) for broad ideas, roadmap questions, and new provider proposals.

Include the exact ClaudeVille release or commit, operating system, Node version and steps to reproduce. Click the desktop top-bar version chip for the full release or run `git rev-parse --short HEAD`. Mention whether the issue also occurs with the built-in simulator at `http://localhost:4000/?sim=1`.

- For provider problems, include the CLI or integration version.
- For visual problems, include the browser version, viewport, zoom, display scale and layout (desktop `/`, mobile `/m/` or compact desktop Strip `/strip/`).
- For World graphics, press `Shift+D` in World mode and copy the **world backend** line. Include the Frontier state if known, any renderer or Frontier overrides such as `?frontier=0`, and the **Surface Relief** setting (Off, Subtle, Rich or unavailable).

Do not post full provider logs, private prompts, tokens, API keys, private file paths, or screenshots with secrets in public issues. Report vulnerabilities through the [security policy](SECURITY.md).
