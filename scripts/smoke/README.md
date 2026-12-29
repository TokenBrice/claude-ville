# Smoke and runtime verification catalog

Deterministic Node checks and Playwright browser smokes complementing `node:test`. Fixture-backed scripts honor `CLAUDEVILLE_TEST_TMPDIR`. "Isolated socket" means an OS-assigned port (never port `4000`).

**Chromium launcher (`support/chromium.mjs`):** Browser smokes resolve `CLAUDEVILLE_CHROME`, then Playwright's bundled Chromium (`npx playwright install chromium`), then system Chrome/Chromium. Real-GPU tools add `gpuLaunchArgs` (Metal ANGLE on macOS; Vulkan ANGLE + `--enable-features=Vulkan --enable-unsafe-webgpu` on Linux). Without GPU flags, headless Chromium runs the Canvas World.

## Tiered smoke catalog (`scripts/smoke/*.mjs`)

Tiers: **`CI`** (split across GitHub Actions `static-and-assets` on Node `22.13.0`, 4-Node `runtime` matrix, `browser-boot`, and `tag-parity` enforcing green `main` CI), **`verify:server`** (isolated server/watcher/security gate), **`verify:browser`** (local Playwright render, lifecycle, emission, and UI gate), **`manual/hardware`** (opt-in local/GPU/benchmark runs).

| Script | Tier | What it proves | Requirements | Runtime | npm wrapper |
| --- | --- | --- | --- | --- | --- |
| `adapters.mjs` | `CI` | Claude discovery, parent linkage, team membership | Temp dir; no server | <1 s | `validate:full` |
| `architecture.mjs` | `CI` | Layer rules, adapter allowlists, loopback bind, CSS scope, Canvas lint, Markdown links, `@AGENTS.md` parity | No server | ~10 s | `verify:architecture` |
| `check-exports.mjs` | `CI` | Rejects unused library exports across app and test helpers | Git checkout | ~13 s | `check:exports` |
| `claude-transcript-aggregate.mjs` | `CI` | Incremental Claude transcript aggregation and bounded rereads | Temp dir | <1 s | `validate:full` |
| `codex-warm-discovery.mjs` | `CI` | Warm Codex discovery caches while detecting file changes | Temp dir | <1 s | `validate:full` |
| `harbor-traffic-bounds.mjs` | `CI` | Harbor ingest, dedupe, bounded state, pier-before-coast allocation (sibling `scripts/harbor/git-event-scenario.mjs`) | No server | <1 s | `test:unit` (`harbor-scripts.test.mjs`) |
| `nfs-benchmark.mjs` | `CI` | Deterministic Node N=300–500 perf baseline across server, client-state, and World sim (`--json`, `--out`, `--only`) | No server | ~4 s | `test:unit` (`nfs-benchmark-smoke.test.mjs`) |
| `overlay-layout.mjs` | `CI` | Randomized overlay placement and dense folding | No server | <1 s | `validate:full` |
| `relationship.mjs` | `CI` | Relationship maps and clean cache reference reuse | No server | <1 s | `validate:full` |
| `tail-cache.mjs` | `CI` | Tail reuse, appends, rotation, truncation, and byte bounds | Temp dir | <1 s | `validate:full` |
| `theme-tokens.mjs` | `CI` | JS/CSS status authority and literal allowlists | No server | <1 s | `check:theme-tokens` |
| `usage-history-bounds.mjs` | `CI` | Usage history stays bounded and rolls up accurately | Temp dir | <1 s | `validate:full` |
| `watcher-topology.mjs` | `CI` | Watch roots are deduplicated, bounded, and registered | Temp dir | <1 s | `validate:full` |
| `world-state-bounds.mjs` | `CI` | Monuments, activity, relationships, trails, visits, and 100-session commit ownership stay bounded | No server | <1 s | `validate:full` |
| `boot-contract.mjs` | `verify:server` | HTML, APIs, WS init/delta/resync, Linux registry residency & waits | Temp dir; isolated socket | Seconds | `verify:server` (`validate:full`) |
| `scoped-invalidation.mjs` | `verify:server` | Scoped cache invalidation, zero warm git subprocesses, worktree/submodule repo identity | Temp dir; Git CLI | <1 s | `verify:server` (`validate:full`) |
| `server-fatal.mjs` | `verify:server` | Fatal exceptions clean watchers and exit 1 | Temp dir; child proc | Seconds | `verify:server` (`validate:full`) |
| `server-security.mjs` | `verify:server` | Loopback bind, Host/Origin policy, WS framing, offline weather opt-in | Temp dir; isolated sockets | Seconds | `verify:server` (`validate:full`) |
| `watcher-runtime.mjs` | `verify:server` | Watch changes propagate over HTTP/WS and clean up cleanly | Temp dir; isolated sockets | Seconds | `verify:server` (direct or wired) |
| `render-smoke.mjs` | `verify:browser` | World/Dashboard/panel/`/m/`/`/strip/` render + WebGPU readback when GPU present; `--boot` in CI `browser-boot`; `--sound` verifies 4-radio Sound panel, 0 px shift, keyboard walk | Playwright; isolated | <1 min (~3 min `--sound`) | `verify:render`, `verify:browser`, CI `browser-boot` |
| `browser-lifecycle.mjs` | `verify:browser` | Mode-switch lifecycle & resource invariants (`--count=20` in gate, default 250; `--loss-reason=destroyed\|unknown` tests WebGPU loss) | Playwright; isolated | Seconds (`--count=20`) / min | `verify:browser` |
| `emission-flight.mjs` | `verify:browser` | Pane energy, transparent edges, closed gates, atlas gutters, nearest-sampling hashes at 2×/3× | Playwright; WebGL2/WebGPU | Seconds | `verify:browser` |
| `ui-remediation.mjs` | `verify:browser` | Recovery, races, keyboard/focus, storage fallback | Playwright; isolated | Seconds | `verify:browser` (direct/wired) |
| `astra-height-smoke.mjs` | `manual/hardware` | GPU readback: footprint height shadowing and authored-unlit vs metal fallback | Playwright; isolated | <1 s | Direct Node |
| `cold-load.mjs` | `manual/hardware` | Uncached World 1920×1080 real GPU: `world:first-frame` ≤ 5 s, no task > 500 ms (`--repeat=3`; exit 2 no GPU) | Playwright; real GPU | <1 min | `smoke:cold-load` |
| `endurance-churn.mjs` | `manual/hardware` | Opt-in WebGL2 churn soak (heap, DOM, canvases, timers, listeners, GL objects, `/proc` RSS; `--minutes 8`) | Playwright; GPU; `/proc` | ~8+ min | `smoke:endurance-churn` |
| `lamplighters.mjs` | `manual/hardware` | Reader, bell, selection, resume in both motion modes, 1280 px Dashboard, 375×667 mobile approvals | Playwright; isolated | Minutes | Direct Node |
| `performance-soak.mjs` | `manual/hardware` | Long-run memory/FPS/reconnect soak (`--renderer=webgl\|webgpu\|canvas`, `--listener-counter-check`, `--rss-gate-check`) | Playwright; GPU (`canvas` opt) | 30 min (1.5 m short; <1 s) | Direct Node |
| `postcard.mjs` | `manual/hardware` | XP-5 Postcards across WebGPU/WebGL2/Canvas: 0 text calls, 99 % readback parity, beacon/plate bounds (`--save`, `--trace`) | Playwright; real GPU | ~3 min | `smoke:postcard` |
| `r1-18.e2e-replay.mjs` | `manual/hardware` | Multi-provider E2E replay through WS snapshots/deltas (separate from `validate:full`; `test:integration` runs `integration/*.test.mjs`) | Temp dir; isolated | Seconds | `test:e2e:replay` |
| `retold.mjs` | `manual/hardware` | `?retold=` timelapse/recorded-day smoke (`--profile`, `--canvas`, `--build-profile`) | Playwright; isolated | Seconds (min `--profile`) | Direct Node |
| `sun-lift.mjs` | `manual/hardware` | SD-3 (`sd3` 0 vs 1) clear-noon luma lift and optional `--baseline-root` byte parity | Playwright; real GPU | ~3 min w/ baseline | `smoke:sun-lift` |
| `trail-camera-benchmark.mjs` | `manual/hardware` | Trail cache/redraw budgets under camera motion | Playwright; isolated | Seconds | `world:benchmark-trails` |
| `v3-environment-truth.mjs` | `manual/hardware` | V3 & reduced-motion truth (`truth`, `static`, `motion` across WebGPU/WebGL2/Canvas; exit 2 if backend absent) | Playwright; real GPU | ~25 min all backends | `smoke:v3-truth` |
| `watcher-footprint.mjs` | `manual/hardware` | Direct/API watcher and FD budgets against running server (port 4000 default) | Linux `/proc`; server | Seconds | Direct Node |
| `webgpu-parity.mjs` | `manual/hardware` | 10.1 WebGL2 vs WebGPU frozen-frame parity (54 cases, composite share(`d ≤ 1`) ≥ 99.9 %, device/context loss, `--burst`) | Playwright; real GPU | ~14 min (~15 s/case) | `smoke:webgpu-parity` |
| `world-fps-benchmark.mjs` | `manual/hardware` | FPS & ladder benchmark (`matrix`, `soak`, `inject`, `dashboard`, `kslope`, `unlocked`, `idle`, `live-parity`, `incident`) | Playwright; GPU (`--disable-gpu` opt) | Minutes | `world:benchmark-fps` |
| `world-visit-paths.mjs` | `manual/hardware` | Live renderer visit-slot uniqueness and gate reachability (Node twin: `visit-reachability.test.mjs`) | Playwright; isolated | Seconds | Direct Node |

### Support modules & sibling verifiers

| Script | Tier | Role | Wrapper |
| --- | --- | --- | --- |
| `support/isolated-server.mjs`, `r1-18.server-bootstrap.cjs` | Helper | Reserves ephemeral loopback port, isolates `HOME`/provider vars, starts/cleans server without touching port 4000 | Imported |
| `support/chromium.mjs`, `support/world-bench.mjs`, `support/night-capture.mjs`, `support/dpr-checks.mjs`, `support/incident-gate.mjs` | Helper | Shared Chromium/GPU launch, V1 pose/state snapshots, FULL ladder night settle, 5-viewport DPR checks, incident gate math (`world-fps-benchmark.test.mjs`) | Imported (`test:unit` for `incident-gate`) |
| `support/js-tokens.mjs`, `support/ws-test-client.mjs` | Helper | Zero-dep JS lexer (`architecture.mjs`, `check-exports.mjs`) and raw WS client (`boot-contract.mjs`, `r1-18.e2e-replay.mjs`, integration tests) | Imported |
| `../world/gpu-burst.mjs`, `../world/golden-hours.mjs` | `manual/hardware` | Timer-independent per-level GPU frame burst (`--debug-load`); T5 6-scene golden-hour luma/order sweep (~90 s, see `docs/rendering-baselines.md`) | `world:gpu-burst`, `world:golden-hours` |
| `../models/resolve.mjs` | `CI` / CLI | Verifies server/browser model resolution, pricing, identity, context window, and sprite mapping (<1 s) | `models:resolve` |
| `../audio/probe.mjs` | `manual/hardware` | Local audio regression gate (virtual-clock loudness/music/front-door + live-app TopBar checks, ~12–15 min; see `scripts/audio/README.md`) | `audio:probe` |

### Additional verification, sprite, visual & vendor npm scripts

| npm script | Tier | Script / purpose |
| --- | --- | --- |
| `models:check`, `models:generate` | `CI` / author | Verify or regenerate `claudeville/src/config/models.generated.js` from `models.json` |
| `check:server`, `check:adapters`, `check:services`, `check:frontend-syntax`, `check:scripts`, `check:git-events`, `check:adapter-fixtures`, `check:artifacts` | `CI` (`validate:quick`) | Syntax checks, git-event parser verification, redacted adapter fixtures, and `/agents/` ignore guard |
| `release:check`, `release:prepare`, `release:verify`, `gate:release` | `CI` / release | Validate/sync `CHANGELOG.md` and versions; `gate:release` runs `release:verify`, `validate:full`, `sprites:check-bakers`, `art:gate`, and `visual:gate` |
| `art:analyze`, `art:gate` | `manual/hardware` / `CI` | Inspect sprite art metrics (`art:analyze`) or ratchet `scripts/sprites/art-budget.json` (`art:gate`, CI) |
| `visual:capture`, `visual:gate`, `visual:board` | `manual/hardware` / `CI` | Capture hardware WebGPU candidate frames, verify golden integrity / OKLab ΔE+SSIM (`visual:gate`, CI), or build visual comparison contact board (`visual:board`) |
| `sprites:check-bakers`, `sprites:validate`, `sprites:audit-ids`, `sprites:audit-refresh`, `sprites:harmonize-roofs` | `CI` / author | Verify all deterministic sprite bakers, manifest/sidecars, ID audit, and roof palette harmonization (`harmonize-roofs.mjs` check runs in `sprites:check-bakers`, not `world:validate-buildings`) |
| `world:validate-buildings`, `world:validate-terrain`, `world:validate-ambient`, `world:capture-render-baselines` | `CI` / `manual/hardware` | Validate building/roof/landmark/terrain/ambient contracts (`validate:full`); `world:capture-render-baselines` captures local render baselines on a GPU host |
| `vendor:refresh-js-yaml` | `manual/hardware` | Re-vendor `claudeville/vendor/js-yaml` from the installed dev dependency |

## Paired incident & live-swarm benchmarks

- **Paired incident (`--mode=incident`):** Compares overview vs close poses on one pinned page (`--incident-cases=4,17`, `--renderer=canvas --postfx=off --headed` or `--renderer=webgpu --frontier=on`). Record a baseline with `--gate=none --out=incident-baseline.json`, then gate candidate runs with `--baseline=incident-baseline.json` (active overview ≥ 50 paints/s, p95 ≤ 33.5 ms; close ≥ 95 % of baseline; ambient cadence ≥ 80 % share, 25–31 paints/s, p95 ≤ 45 ms). Use `--disable-gpu` for software Canvas pairs, or `--attribution` for pass timings.

### Live-swarm parity benchmark

WebGPU-only (`--renderer=webgpu`, Frontier on) clustered workloads `w2-live-{50,100,150}-agents` at 00:49 clear, `2560x1440` DPR 1, zoom 2, collapsed sidebar (`--camera-mode=auto|fixed`, `--agents=<N>` up to 600):
```sh
npm run world:benchmark-fps -- --mode=live-parity --counts=50,100,150
```
- **Caveat:** Headless Chromium uses software compositing (`SoftwareRenderer`) and 60 Hz rAF pacing; only compare arms run in the same window mode on the same host.

## Change-to-check matrix

| Change | Focused checks |
| --- | --- |
| Identity / pricing / sprites | `npm run models:check`; `npm run models:resolve -- <provider> <model>`; `npm run sprites:audit-refresh`; `npm run art:gate` |
| Panel DOM / Shared UI | `npm run test:unit`; `node scripts/smoke/ui-remediation.mjs`; `npm run verify:render` |
| World rendering / GPU / WGSL | `npm run verify:render`; `npm run world:validate-buildings`; `npm run world:validate-terrain`; hardware: `smoke:webgpu-parity`, `smoke:v3-truth`, `visual:capture` + `visual:gate`, `world-fps-benchmark.mjs` |
| Adapters / Server / WS | `npm run check:adapters`; `npm run check:adapter-fixtures`; `npm run check:server`; `npm run test:integration`; `npm run verify:server` |
| Sound / audio | `npm run test:unit`; `npm run verify:render -- --sound`; `npm run audio:probe` (local) |
| Docs / catalogs | `npm run verify:architecture`; `node --test scripts/tests/catalog-check.test.mjs` |

Use `npm run test:focused` (`-- --list`/`-- --route`) for changed-file routing, `npm run validate:quick` for the fast deterministic loop, and `npm run validate:full` (adds `test:integration`, fast smokes, `verify:server`, world validators, `sprites:validate`, and vendored YAML check) before pushing. `npm run gate:release` runs every browser-free CI gate (`release:verify`, `validate:full`, `sprites:check-bakers`, `art:gate`, and `visual:gate`).
