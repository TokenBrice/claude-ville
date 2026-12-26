# GitHub images

These are captures of the running application, refreshed for v0.78.0 (*The
Hundred-Strong*). The `readme-showcase` simulator supplies 37 fictional agents
across all ten providers and four projects, plus synthetic Harbor commits.
Paths, messages, tool history, usage, and costs are sample data. The `SIMULATED`
indicator remains visible in application screenshots.

From the repository root, with the maintained server running via `npm run dev`
at `http://localhost:4000` and the existing Playwright development dependency:

```sh
node scripts/world/capture-marketing.mjs         # Preview in output/playwright/
node scripts/world/capture-marketing.mjs --write # Replace these eight PNGs
```

The script uses the unified Chromium launcher (`CLAUDEVILLE_CHROME`, Playwright's
bundled Chromium, or system Chrome) with hardware GPU flags and the WebGPU +
Frontier renderer (`?renderer=webgpu&frontier=1`), checks the hardware WebGPU
adapter and Frontier pass readiness, and fails on browser errors or unexpected
API requests. Because headless Vulkan Chromium does not copy the WebGPU
swapchain surface into CDP screenshots, the script synchronizes on a live frame,
reads the hardware WebGPU `composite` target (preserving premultiplied sky alpha
so `#worldCanvas` painted mountains and winter aurora shine through), and stages
it at `z-index: 1` behind `#worldOverlayCanvas` for the instant of each capture.
It uses fresh browser contexts, supplies synthetic session details and
marketing-only post-baseline token progress (plus `gpt-6.3-astra` labels on the
two Astra villagers without modifying shared golden fixtures), and never fetches
live session, provider, account, or usage data. It closes its browser without
stopping the maintained server. A software-only renderer fails the capture; use
a machine with a working hardware GPU rather than removing that check. Install
Chromium with `npx playwright install chromium` or point `CLAUDEVILLE_CHROME` at
Chrome if needed.

Application images are 1920 × 1200 at DPR 1. Summer captures pin mid-summer
(`2026-07-15`) before boot and apply the authored solar site after boot so
foliage and shadow geometry stay consistent across seasons; daylight is fixed at
10:30 and night at 22:00 with clear weather. The winter aurora capture uses a
separate mid-winter context (`2026-01-15`) with settled snow history and a clear
22:00 sky so sculpted snow overlays and continuous northern aurora curtains
render together. Camera framing is fixed; villagers, particles, elapsed times,
and the current tune remain live, so captures are not pixel identical. The FPS
indicator alone is hidden because an automated screenshot run is not a
performance benchmark. Review every resulting image for framing, readable
controls, accurate copy, and absence of personal data before publishing.

| File | Purpose |
| --- | --- |
| `world-day.png` | README hero: Three Waters village in WebGPU + Frontier, 37 agents, and attention indicators |
| `world-night.png` | Deep-blue night lighting, lit guild rooms, firelight pools, and planar Harbor reflections |
| `world-winter-aurora.png` | Mid-winter snow overlays, frozen spring pools, and continuous northern aurora above alpine peaks |
| `building-sheet.png` | Grand Lore Archive exterior and walnut Building Sheet with reading, search and file counts, the roster and the most consulted files |
| `dashboard.png` | Approval call cards with reactive alert portraits and agents grouped by project |
| `activity-panel.png` | Selected agent (`6.3 Astra`) at the Forge, showing LIVE tool history, messages, context, and cost |
| `sound-popover.png` | Sound presets, playing tune, volume, and hush controls |
| `claudeville-og-card.png` | 1280 × 640 social preview, composed from the captured WebGPU village canvas |

The social card adds the project name and tagline to an actual screenshot crop
derived from `#worldCanvas` bounds. The script optimizes PNG size (using
`oxipng`/`pngquant` when available) and checks that the social preview stays
below GitHub's 1 MB size limit. Committing it does not update GitHub's social
preview: a repository administrator must upload `claudeville-og-card.png` in
**Settings → Social preview → Edit → Upload an image**.
See [GitHub's social preview instructions](https://docs.github.com/en/repositories/managing-your-repositorys-settings-and-features/customizing-your-repository/customizing-your-repositorys-social-media-preview).
