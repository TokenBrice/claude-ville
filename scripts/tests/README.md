# Test catalog

ClaudeVille uses Node's built-in `node:test` runner. The fast unit suite needs the installed dev dependencies (`js-yaml` and `pngjs` for the manifest and sprite tests) but no build, browser, real provider home, or running server:

```sh
npm run test:unit
node --test scripts/tests/turn-state.test.mjs
node --test --test-name-pattern "completed" scripts/tests/turn-state.test.mjs
npm run test:unit -- scripts/tests/turn-state.test.mjs
```

## Focused runs

Use `test:focused` from the repository root to check work in progress. It compares the current tree with HEAD, including staged, unstaged, deleted and untracked files. The optional `--since=<ref>` changes the base commit. Use `--for` to supply an explicit list of repository paths instead.

```sh
npm run test:focused
npm run test:focused -- --since=main --list
npm run test:focused -- --route --for claudeville/server/watchManager.js
npm run test:focused -- --for claudeville/css/reset.css claudeville/src/config/theme.js
npm run test:focused -- --deep --for claudeville/src/config/models.generated.js
```

Both `--list` and `--route` are dry runs. They show the selected filenames, why each suite was selected, the checks that would run and the matching deeper checks from [AGENTS.md](../../AGENTS.md#validation). Without either flag the runner syntax-checks existing changed JavaScript files, runs matching cheap guards for models, theme tokens and architecture, then executes the selected unit suites. It prints recommendations for integration, server, browser, local-log, audio and hardware GPU checks. Run those separately when applicable.

[select-tests.mjs](support/select-tests.mjs) follows imports in reverse using the same [scanner](../smoke/support/dep-graph.mjs) as `check:exports`. It also matches literal filenames in tests and maps known assets and subprocesses to their contracts. Every selection includes `architecture-guardrails.test.mjs` and `catalog-check.test.mjs`. Read warnings for deleted paths, unmatched changes and repository-wide configuration. Passing those two suites alone gives little assurance about runtime changes.

By default each input gets all reachable suites up to 100. Above that limit the runner warns and keeps direct consumers, tests importing through one re-export, literal mentions and explicit mappings. This limit applies separately to each input. Use `--hub-cap=N` to adjust it, or `--deep` for all reachable suites. Dynamic loading, fixture conventions, generated assets and cross-process behavior can evade static analysis. Run `test:unit` for full unit coverage.

## Running and debugging suites

`test:unit` discovers top-level `scripts/tests/*.test.mjs` files. Pass paths or basenames to run specific suites. Use `npm run test:unit -- --list` to see the full inventory by lane. Each file gets a fresh Node process. Parallel suites run first, then the suites in `SERIAL_TESTS` in [run-unit.mjs](run-unit.mjs) run one at a time. The default parallel worker count is available CPUs minus one, bounded to 4–8. Override it with `--test-concurrency=N`.

The default reporter prints one summary per lane plus failing tests, locations and assertion details. Use `--verbose` for Node's spec output and timing diagnostics. In CI or with `--strict-timing` the extracted timing cases also enforce their wall-clock caps. Run strict timing on a quiet machine. Algorithmic costs, cache limits, slice boundaries, data integrity and pixel equality remain assertions under load.

```sh
npm run test:unit -- --verbose --test-concurrency=2
npm run test:unit -- --strict-timing scripts/tests/*-timing.test.mjs
npm run test:integration
```

Integration tests use isolated production servers on ephemeral sockets. Leave the operator's server and port 4000 alone. Set `CLAUDEVILLE_TEST_TMPDIR` to a writable directory if the OS temporary directory is unavailable.

## Suite map

Look up descriptive prefixes here, then use `--list` for current filenames. Historical campaign names stay in place. Their suffixes describe the area.

| Prefix or file family | Area and useful contracts |
| --- | --- |
| `turn-state`, `session-`, provider names | Transcript parsing, tool identity, session lineage, activity and attention transitions. |
| `model-registry`, `pricing`, `spend-`, `usage-` | Generated resolver parity, usage aggregation, quota failures, pricing and spend history. |
| `agent-`, `chronicle-`, `simulation-` | Agent lifecycle, identity, biography, recorded history and simulation isolation. |
| `server-`, `git-`, `hook-`, `hobotnica-` | Local API and WebSocket behavior, filesystem watchers, Git workers, hooks and push updates. |
| `harbor-`, `bridge-`, `movement-`, `pathfinder` | Repository identity, commit traffic, water routes, walkability and movement budgets. |
| `world-`, `camera-`, `weather-`, `ground-`, `coast-` | Projection, camera motion, weather, terrain fields and sliced bakes. |
| `sprite-`, `portrait-`, `material-`, `manifest-` | Asset sidecars, palette and relief constraints, roster and authoring tools. |
| `gpu-`, `shader-`, `render-`, `*-perf` | Record packing, shader parity, allocation bounds and frame caches. |
| `dashboard-`, `panel-`, `frontend-`, `ui-` | DOM behavior, presentation models, keyboard flows and cleanup. |
| `audio-`, `sound-`, `cue-` | Cue scheduling, mix budgets, lifecycle and audio regression judges. |
| `architecture-`, `catalog-`, `check-exports`, `focused-runner`, `release-` | Guard fixtures, command wiring, change selection and release metadata. |
| `integration/` | Production HTTP payloads, WebSocket deltas, replay, ingestion and shutdown. |

## Notable contract tests

- `model-registry.test.mjs` compares browser and server resolution for the current model registry. Run `models:check` alongside it after editing the registry.
- `manifest-validator.test.mjs` uses scoped and negative fixtures. The complete roster, pixel rebuilds and art budgets run through `sprites:validate`, `sprites:check-bakers` and `art:gate`.
- `w0-d.visual-qa.test.mjs` exercises the medium contract, gate decisions and visual comparison logic. Use `visual:gate` for golden integrity. Candidate pixel comparisons need a hardware WebGPU capture.
- `integration/session-payload-contract.test.mjs` checks the browser-facing fields in [session-contract.mjs](support/session-contract.mjs). The pipeline replay suite checks real deltas and reconnect behavior.
- `catalog-check.test.mjs` checks script targets, verification catalogs, the docs index and the frozen set of legacy campaign filenames.

## Conventions

- Name tests as the behavior they prove and keep fixtures deterministic.
- The unit runner gives each file its own process. It runs the parallel suite first, then runs the timing suites listed in `run-unit.mjs` one file at a time.
- Inject a fixed clock for exact boundaries. Some tests use `Date.now()` for unique import/IndexedDB names, fresh filesystem timestamps, or relative-time fixtures; wall-clock use is allowed when assertions do not depend on an exact instant.
- CommonJS adapter/service modules load via `createRequire`; browser ES modules import directly.
- Transcript fixtures are documented in `scripts/adapters/fixtures/README.md`; browser pixels and live lifecycle behavior belong to smoke and visual checks.

## Verification command index

| Area | Commands |
| --- | --- |
| Syntax/static contracts | `check:server`, `check:adapters`, `check:services`, `check:frontend-syntax`, `check:scripts`, `check:git-events`, `check:adapter-fixtures`, `check:theme-tokens`, `check:artifacts`, `check:exports` |
| Tests | `test:focused`, `test:unit`, `test:integration`, `test:e2e:replay` |
| Models | `models:generate`, `models:check`, `models:resolve` |
| Focused verification | `verify:architecture`, `verify:server`, `verify:render`, `verify:browser` |
| Gates | `validate:quick`, `validate:full`, `gate:release` |
| Release | `release:check`, `release:prepare`, `release:verify` |
| Local audio | `audio:probe` (see the [audio guide](../audio/README.md)) |

See the [smoke catalog](../smoke/README.md) for runtime prerequisites. `validate:quick` checks generated models and P3 variants, static contracts, syntax, unit tests and sprite IDs. `validate:full` adds integration, server and runtime smokes, World configuration, the sprite manifest and vendored YAML parity. `gate:release` runs release verification, full validation, sprite bakers, art budgets and golden integrity. Follow the [release workflow](../../CONTRIBUTING.md#releases) for the remaining local checks and CI sequence.
