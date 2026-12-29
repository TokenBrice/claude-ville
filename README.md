# ClaudeVille

**Keep an eye on every coding agent. Give them a village.**

[![Release](https://img.shields.io/github/v/release/TokenBrice/claude-ville)](https://github.com/TokenBrice/claude-ville/releases)
[![CI](https://img.shields.io/github/actions/workflow/status/TokenBrice/claude-ville/ci.yml?label=CI)](https://github.com/TokenBrice/claude-ville/actions/workflows/ci.yml)
[![MIT](https://img.shields.io/badge/license-MIT-blue.svg)](./LICENSE)
[![Node](https://img.shields.io/badge/node-%3E%3D22.13.0-3c873a)](./package.json)

ClaudeVille is a local dashboard for people running several AI coding agents across projects and providers. See who is working, who needs your approval, and where tokens are going—without cycling through every terminal.

Each session becomes a villager in a living HD-2D pixel-art world. Leave it on a second monitor for a glance at your agents, pin the compact `/strip/` companion beside your editor, or switch to Dashboard mode when you need the details. Your existing CLIs keep doing the work; ClaudeVille observes their session files read-only.

![ClaudeVille World mode rendered in WebGPU with Frontier reflections, showing 37 simulated coding agents across the Three Waters isometric island, a project sidebar, and attention indicators](./docs/assets/github/world-day.png)

[Quick start](#quick-start) · [What you can see](#what-you-can-see) · [Providers](#supported-providers) · [Troubleshooting](./docs/troubleshooting.md) · [Changelog](./CHANGELOG.md)

## Quick start

You need **Node.js 22.13.0+**, Git, macOS or Linux, and a desktop browser at least **1280px wide**.

```bash
git clone https://github.com/TokenBrice/claude-ville.git
cd claude-ville
npm run dev
```

Open **[localhost:4000](http://localhost:4000)** and keep using your coding CLIs as usual. ClaudeVille discovers supported session stores on the same machine. No package install, build step, or ClaudeVille account is needed to run it.

**Try it before running agents:** open the [simulated village](http://localhost:4000/?sim=1&scenario=readme-showcase) after starting the server (add `&timelapse=1` for a 60-second dawn-to-night sweep, or try the [100-worker swarm scenario](http://localhost:4000/?sim=1&scenario=w2-live-100-agents)), or choose **VISIT A SIMULATED VILLAGE** when ClaudeVille finds no provider; the chip in the top bar reads `SIMULATED` and offers the way back. The showcase uses 37 fictional sessions across all ten providers, including agents waiting for approval and pending Harbor commits. All screenshots in this README use this simulator on hardware WebGPU + Frontier, with synthetic session detail and post-baseline token progress.

**Three local shells:** `/` is the full desktop village and Dashboard, `/strip/` is a compact desktop Village Strip companion rail, and `/m/` is a touch layout for a server running on the phone itself. The server binds to loopback (`127.0.0.1:4000`) and is not reachable over your LAN. No agents showing up? Start a CLI session and check [provider detection and session visibility](./docs/troubleshooting.md#providers-detected-but-apisessions-is-empty).

## What you can see

| When you want to… | ClaudeVille shows you… |
| --- | --- |
| **Find the next agent that needs you** | Approval waits, errors, and rate limits in the top bar, sidebar, World attention plates, Command queue, Pharos Lighthouse distress beacon, and Dashboard call cards. Press **A** to jump to agents needing attention, then to finished leads waiting for your next prompt, in either mode. |
| **Keep track of parallel work & swarms** | Agents grouped by project across 46 distinct villagers with 138 reactive 64×64 portraits, effort halos, nested parent/child crews, Hobotnica/T3 Code delegate lineage, active tools, `/rename` labels, and plans where recorded—built to stay legible and responsive even with 100-agent swarms. |
| **Inspect an agent or a guild** | Click a villager for the **Activity Panel** (`LIVE`, `WORK`, and `LIFE` tabs: tool history, messages, prompt, working set, causal waterfall, plan, and journey) or click any of the **nine landmarks** for its **Building Sheet** (guild medallion, live metrics, selectable roster, and building-specific activity). Dashboard rows expand inline for a closer look. |
| **Watch usage, cost, and quotas** | Observed token totals, live burn rate, available context usage, a Spend Map by project and provider, and Claude, Codex, GLM, and Antigravity weekly/five-hour limits in the Dashboard quota rail and on the Runic Tide-Terrace's four carved pillars. Cost is marked provider-reported, mixed, or estimated; missing data is never reported as zero. |
| **See work waiting to ship** | A Harbor ledger of unpushed commits by repository and branch, clickable **Harbor Fleet Cards**, moored ships in the World, departures under sail on verified pushes, incoming PR/pull cutters, and failed-push distress returns. |
| **Review a day or share a view** | A local **Chronicle** with **Day Retold** (`?retold=YYYY-MM-DD` full-day playback), the Hall of Lives, Tapestry PNG and Markdown/CSV exports, **Postcards** (**P**) and **Postcard Studio** (**Shift+P**) for name-free framed captures, and the opt-in local BYOK **Illuminated Chronicle** studio. |
| **Look away without losing the thread** | Optional desktop notifications and sound signals for waits, errors, and limits. Sound starts off; the **Town band** adds a day/night soundtrack. |

Approval and status signals depend on what each CLI records. ClaudeVille distinguishes observed, inferred, and stale information; [optional lifecycle hooks](./docs/troubleshooting.md#permission-prompts-are-inferred-or-arrive-late) can improve approval detection. You approve commands and direct agents in their own CLI (or jump straight to a Hobotnica session via **Open in Hobotnica**).

### World mode: awareness at a glance

Villagers head to the **Forge** to code, the **Archive** to read, the **Portal** for subagents and web lookups, the **Task Board** for plans, the **Mine** for token burn, **Command** for approvals, the **Harbor** to ship commits, the **Pharos Lighthouse** in distress, and the **Tavern** to rest. All 46 characters have distinct sprites, eight-direction run cycles, and craft rituals. Hover over a villager for a quick status plate. Busy guilds fly pennants, light occupied windows by day, and glow with firelight and lanterns after dark.

The **Three Waters** island pairs terraced springs, canals, a stone bridge, tidal arches, western cliff lookouts, and the open arches of the Forge and Tavern with local-clock solar light, planar WebGPU Harbor reflections, HD-2D **Surface Relief** (`Off`, `Subtle`, `Rich`), four-season scenery with sculpted **Winter** and **Autumn** architectural overlays, wildlife, and continuous winter auroras over painted alpine horizons. Weather is modeled by default; for non-commercial use, **Settings → Village weather → Real sky** adapts the latest forecast for your system timezone's city, including rain and snow in any month, while **Idyllic** holds perpetual clear skies offline.

Use the World dock to choose **FREE**, **AUTO**, or **AMBIENT** camera behavior. Press **F** to frame the village, hold **B** (**Shift+B** to lock) to read work labels, press **H** for chrome-free **Theatre** mode, press **C** for **Council Focus** on an active crew, press **R** for a 60-second trail replay, press **P** for a name-free postcard (**Shift+P** for **Postcard Studio**), and use **/** or **Ctrl/Cmd+K** to find an agent. Click any villager, landmark building, Harbor ship, or Runic quota pillar to inspect it. Enable **Settings → The Glass** and hold **G** over the village to see names and work labels under the lens.

<details>
<summary>See the village at night</summary>

![ClaudeVille at night in WebGPU + Frontier with deep-blue night grading, lit guild rooms, firelight pools, and planar Harbor reflections](./docs/assets/github/world-night.png)

</details>

<details>
<summary>See winter snow and the northern aurora</summary>

![ClaudeVille on a clear mid-winter night with sculpted snow overlays on roofs, frozen spring pools, warm lantern light, and continuous green and violet aurora curtains above alpine peaks](./docs/assets/github/world-winter-aurora.png)

</details>

<details>
<summary>See the Grand Lore Archive’s Building Sheet</summary>

![Grand Lore Archive beside its walnut Building Sheet showing reading and search counts, the roster and the most consulted files](./docs/assets/github/building-sheet.png)

</details>

### Dashboard mode: read the work

Scan project groups, filters, current tools, recent activity call tapes, elapsed time, tokens, and costs. Call cards bring agents needing attention to the top with reactive alert portraits and retain your selected exception across filters; expand any row inline for session detail.

![ClaudeVille Dashboard showing attention call cards with reactive alert portraits and agent rows grouped by project, with current work, call tapes, tokens, and costs](./docs/assets/github/dashboard.png)

### Activity Panel: follow one agent

Select a villager or sidebar entry to inspect the session behind it across **LIVE** (current tool, tool history, messages, context, and cost), **WORK** (prompt, plan, working set, and causal waterfall), and **LIFE** (village journey and biography).

![The Activity Panel for Astra (6.3 Astra), a simulated Codex agent at the open-front Forge, showing LIVE tool history, messages, context usage, and estimated cost alongside the Task Board](./docs/assets/github/activity-panel.png)

<details>
<summary>See sound controls: Signals and Town band</summary>

Choose **Signals** for attention bells or **Town band** for continuous town music with the same alerts (or **Town band only** for music without bells). The sound popover includes volume, a test bell, and a one-hour hush. **M** toggles sound.

![ClaudeVille sound popover with Off, Signals, Town band, and Town band only presets, volume, and hush controls over the village](./docs/assets/github/sound-popover.png)

</details>

## Supported providers

| CLI | Local session source |
| --- | --- |
| **Claude Code** | `~/.claude/` |
| **OpenAI Codex CLI** | `~/.codex/sessions/` |
| **Google Antigravity (`agy`)** | `~/.gemini/antigravity-cli/` (plus best-effort discovery of `~/.gemini/antigravity/`, `~/.gemini/antigravity-ide/`, T3 Code's `~/.t3/userdata/providers/antigravity/*/antigravity-acp/`, and Hobotnica's `$HOBOTNICA_HOME/userdata/providers/antigravity/*/antigravity-acp/`) |
| **Google Gemini CLI** | `~/.gemini/tmp/` |
| **xAI Grok CLI** | `~/.grok/sessions/` |
| **Kimi / Kimi Code** | `~/.kimi/sessions/` and `~/.kimi-code/sessions/` |
| **OpenCode** | `~/.local/share/opencode/opencode.db` |
| **OMP (Oh My Pi)** | `~/.omp/agent/sessions/` |
| **DeepSeek agents (`deepseek-cc-mcp` MCP server)** | `~/.local/state/deepseek-cc-mcp/` (or `DEEPSEEK_CC_STATE_DIR`) |
| **GLM agents (`glm-cc-mcp` MCP server & ACP)** | `~/.local/state/glm-cc-mcp/` (or `GLM_CC_STATE_DIR`), standalone ACP logs (`CLAUDEVILLE_GLM_ACP_SESSION_DIR`), and T3 Code / Hobotnica ACP state |

Providers are detected independently; you only need one, and the simulator needs none. OpenCode, T3 Code, and Hobotnica databases open read-only through Node's built-in `node:sqlite`. Model families served through another provider retain their identity—including Google Gemini (Carbon, Argon, Neon, Hydrogen, Flash) through Antigravity and DeepSeek and z.AI GLM through OMP or OpenCode.

**T3 Code & Hobotnica integration:** ClaudeVille reads T3 Code (`~/.t3/userdata/statev2.sqlite`) and Hobotnica (`$HOBOTNICA_HOME/userdata/statev2.sqlite`) read-only for delegate lineage, renamed thread titles, and ACP GLM runs. Hobotnica can also push live sessions (including push-only DeepSeek and GLM sessions) over the authenticated loopback bridge (`POST /api/ingest/hobotnica`) and focus threads directly via **Open in Hobotnica** (`POST /api/focus`).

See the [adapter reference](./claudeville/adapters/README.md) for provider-specific capabilities and the [model registry](./claudeville/src/config/models.json) for labels, pricing, context windows, and sprites.

## Local and read-only

- **Your session files stay on your machine.** The server binds to `127.0.0.1:4000`. ClaudeVille has no hosted backend or telemetry and does not write to provider session files. Optional push ingestion (Claude/Codex/Gemini hooks and the bearer-token Hobotnica bridge) is loopback-only.
- **Git inspection is read-only.** The Harbor queries active project repositories and GitHub checkouts under `~/Documents/git`. [Configure or disable repository discovery](./docs/troubleshooting.md#providers-detected-but-apisessions-is-empty) to suit your workspace.
- **Dashboard history stays on your machine.** Settings and the Chronicle use the browser's `localStorage` and `IndexedDB`. The server keeps 14 days of spend totals in `~/.claudeville/spend.json`.
- **Quota checks talk only to their respective provider APIs when local credentials exist.** When existing local credentials are present, the server requests usage limits from Anthropic (Claude OAuth), z.AI (GLM quota credentials), and Google (Antigravity OAuth quota fallback when local cache needs refresh). Session transcripts are never sent with quota requests.
- **Real sky is opt-in.** While a live tab has it on, the server requests a forecast at most once an hour from Open-Meteo using coarse timezone-city coordinates and fixed forecast parameters. Open-Meteo may log the IP address and coordinates. Forecasts older than three hours give way to modeled weather. [Open-Meteo terms and privacy](https://open-meteo.com/en/terms) · [Forecast attribution and mapping](./docs/design-decisions.md#village-weather-uses-an-hourly-forecast-only-on-opt-in)
- **The Illuminated Chronicle is opt-in local BYOK.** Off by default. Only when you supply your own Gemini API key (`CLAUDEVILLE_GEMINI_API_KEY` or a `0600` local key file) and click to generate a storybook plate does the server call Google's Gemini image API. **Personalized Day** (default) sends the date, top project names, lead villager roles, sanitized commit/release themes, and any optional note while scrubbing secrets, file paths, and URLs; **Strict Zero-PII** sends symbolic-only input. Generated plates stay on disk locally. [Illuminator API and privacy details](./docs/local-api.md#chronicle-illuminator-opt-in-local-byok)

Review screenshots before sharing: live sessions can show prompts, messages, commands, project names, and file paths. Press **P** in World mode (or **Shift+P** for Postcard Studio) to save a name-free postcard, or use the simulator for public captures. Report vulnerabilities through [the security policy](./SECURITY.md).

## Requirements and rendering

The runtime is a Node server plus static vanilla JavaScript, with zero runtime dependencies and no build step. CI checks Node 22.13.0, 22, 24, and 26.

World mode defaults to **WebGPU** on supported Chromium hardware—enabling **Frontier** planar Harbor water reflections, wind/ripple passes, and HD-2D photometric **Surface Relief** (`Off`, `Subtle`, `Rich`)—with **WebGL2** and **Canvas 2D** fallbacks. With Frontier enabled, WebGL2 applies Surface Relief to the ground only. Canvas leaves it off. Display P3 and WebGPU HDR highlights are available on compatible displays. If graphics fail, try [`?renderer=canvas`](http://localhost:4000/?renderer=canvas) and the [graphics troubleshooting guide](./docs/troubleshooting.md#world-looks-flatter-than-the-screenshots-runs-the-canvas-renderer-or-you-need-a-different-gpu-backend). Dashboard mode presents the same sessions as DOM rows, and `/strip/` and `/m/` provide dedicated compact desktop and phone layouts.

## Contributing and support

Provider fixes, redacted fixtures, documentation, and focused visual improvements are welcome. Start with [CONTRIBUTING.md](./CONTRIBUTING.md) for development setup and checks. Development tools need `npm ci --ignore-scripts`; browser checks also need `npx playwright install chromium` (or a system Chrome via `CLAUDEVILLE_CHROME`).

- [Support](./SUPPORT.md) — setup help and where to report a problem.
- [Issues](https://github.com/TokenBrice/claude-ville/issues/new/choose) — reproducible bugs, provider parsing, and focused requests.
- [Discussions](https://github.com/TokenBrice/claude-ville/discussions) — ideas, questions, and new provider proposals.
- [Documentation index](./docs/README.md) — runtime ownership, rendering, sound, and contributor workflows.
- [Local server API](./docs/local-api.md) — HTTP endpoints, Hobotnica bridge, Illuminator routes, and WebSocket updates.
- [Changelog](./CHANGELOG.md) — release history, also available from the version chip in the app.

ClaudeVille is a public fork of [honorstudio/claude-ville](https://github.com/honorstudio/claude-ville). This repository maintains the multi-provider version.

[MIT licensed](./LICENSE).
