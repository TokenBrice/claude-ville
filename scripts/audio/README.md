# ClaudeVille listening harness and audio probe

Renders the shipped ClaudeVille soundscape to WAV and turns each render into metrics (JSON) and a spectrogram/loudness plot (PNG). Nothing in the repository is modified: shipped modules are served read-only from `claudeville/`, and renders write to `$CLAUDEVILLE_TEST_TMPDIR/claudeville-audio-renders/` (or OS temp).

Run from the repo root. Requires only Node and the repo's dev dependency `playwright` (+ Chromium) — no ffmpeg, sox, or scipy. Dev-only; nothing here ships.

For full per-check acceptance criteria, virtual-clock mechanics, capture methods, fidelity caveats, JSON metrics, and PNG layout, see [`CHECKS.md`](CHECKS.md).

## The probe (`npm run audio:probe`)

For a short feedback loop run `npm run audio:probe:fast` (`--quick`). It checks the songbook, eight simulated Town band hours, Evensong grammar, limiter, alert honesty and runtime gain lint. Use `--only songbook,townbandhours,evensong` to run the three analysis checks without Chromium.

A **local maintainer gate**, separate from `validate:full` and CI. Exits non-zero on any `FAIL` and writes artifacts only with `--out` or `--update`. Typical runtime is ~12–15 minutes with `--jobs 2` (virtual-clock checks ≈ 8–10 min — `musicstems` runs two renders per piece of `PIECES`, day and night in the Isle Band, growing with the songbook — plus live-app checks ≈ 4.5 min). Run on a quiet host for `fps` and `bank` slice timings.

```sh
npm run audio:probe:fast                              # quick regression checks
npm run audio:probe                                   # all virtual-clock + live-app checks
node scripts/audio/probe.mjs --only scenes            # subset (e.g. calibrate PROGRAM_TRIM_DB)
node scripts/audio/probe.mjs --only musicstems,isleband,nightmusic --pieces anvilReel,watchfireRevel --jobs 2  # filter specific pieces
node scripts/audio/probe.mjs --only musicstems,isleband,nightmusic --shard 1/4 --jobs 2  # shard the 40-piece stem matrix
node scripts/audio/probe.mjs --only scenes,margins --no-worklets  # native limiter/meter fallbacks
node scripts/audio/probe.mjs --update                 # re-measure and rewrite baselines/scenes.json
node scripts/audio/probe.mjs --jobs 3 --seed 7        # parallel virtual renders, custom seed
node scripts/audio/probe.mjs --out /tmp/probe         # keep probe-report.json and every WAV
node scripts/audio/probe.mjs --soak                   # 20-minute realtime soak (SCN-9)
```

Each line prints `PASS`, `FAIL`, `INFO`, or `WARN`. Targets come from `Loudness.js`; committed `baselines/scenes.json` checks drift independently. For UI acceptance of the top-bar sound control (states at 1280/1440, 0 px shift, keyboard walk), run `npm run verify:render -- --sound` (`scripts/smoke/README.md`).

### Check groups (details in [`CHECKS.md`](CHECKS.md))

| Group | Checks | Scope |
| --- | --- | --- |
| Loudness, margins & switching | `scenes`, `margins`, `limiter`, `switch`, `ducks`, `avsync`, `determinism`, `baseline` | S2 Town band target (−31 ± 1 LUFS-I), 3 urgent lanes over Town band & Signals (−80 LUFS floor), worklet/native limiter, preset fade clicks, ≤ 5 % ducking, AV sync, drift vs `baselines/scenes.json`. |
| Transport, pause, air & memory | `transport`, `pause`, `air`, `bank` | 10-min `Transport.js` underruns/tick budget, frozen hidden-tab pause/resume, day/night Island Air T60, `SampleBank` `MEMORY_BUDGET` & ≤ 5 ms slices. |
| Signals, ladder & captions | `discrim`, `ladder`, `cluster`, `outcomes`, `captions`, `honesty`, `quietmix` | 5 live cue voices + 18 retired silent scores, 61-min D6 reminder ladder, 6-raise cluster, outcome/caption matrix, stale honesty, blurred −3 dB quiet mix. |
| Music & songbook | `musicstems`, `isleband`, `nightmusic`, `score`, `townband`, `percussion` | All `PIECES` × day/night (Isle Band, 2 renders/piece): per-seat balance, band steps, laptop/mono/night presence, ≤ −60 dB stop lint, 8-hr headless `score-analyzer.mjs`, 60-min Town band rotation/breaths/deceptive cadence, workshop percussion correlation. |
| Front-door & listening options | `signals`, `awaken`, `listening` | Signals −80 dBFS floor, first-enable awakening level, Mono/Speakers parity & Soften attack/duck scaling. |
| Live-app (isolated server) | `lint`, `routing`, `away`, `ceremony`, `continuity`, `fps`, `awakening`, `captionprobe` | HAR-4 envelope lint, bucket routing, away/blur/resume wake, council ceremony, blur continuity, `perf-12-agents` ≤ 0.1 ms p95 frame cost, ≤ 150 ms real-click awakening, sound-off caption toasts. |

## Listening harness

```sh
T=scripts/audio/tools/audio-capture.mjs

node $T list                                   # every target: category, method, name
node $T all --jobs 4                           # full baseline → <renders>/baseline/<category>/ + <renders>/INDEX.md
node $T cue-summons-urgent                     # one target → <renders>/scratch/<category>/
node $T bgm                                    # a whole category (cues, cues-pan, bgm, signals, fidelity)
node $T 'bgm-*' --jobs 4                       # name prefix glob
node $T signals-day-urgent --seconds 20 --out /tmp/x   # override the recorded length (warmup unchanged) and the output root
node $T analyze some.wav [--markers m.json] [--out dir]   # metrics + PNG for any WAV (PCM 8/16/24/32, float 32/64)
node $T index                                  # rebuild <renders>/INDEX.md from <renders>/baseline/**/*.json
node $T replot [--out dir]                     # re-analyse every WAV under a root and redraw PNG/JSON (after a metric/plot upgrade)

# prototype a new recipe and render it through the identical analysis (one command):
node $T snippet --snippet scripts/audio/tools/snippets/example-glass-bell.js --seconds 5 --offline
# A/B a code change against a catalog target: patch prototypes in a snippet's `before(api)`, render the same target
node $T bgm-willowbrook-steady --snippet my-change.js --name bgm-willowbrook-steady-changed
```

`<renders>` is `$CLAUDEVILLE_TEST_TMPDIR/claudeville-audio-renders` (or the OS temp dir). Flags:
`--seconds N` (recorded seconds after warmup; for song/loop targets the song/loop decides),
`--out dir` (default `<renders>/baseline` for `all`, else `<renders>/scratch`), `--jobs N` (parallel
realtime pages, default 6), `--seed N` (Math.random seed, default `0x5eed`), `--name id` (rename a
single target or a snippet render), `--offline` (snippet on an OfflineAudioContext),
`--volume-step 0-10` (snippet master volume step, default the standard step 6).

Every render writes `<name>.wav` (32-bit float stereo, context rate — 48 kHz in headless Chromium; float
because the quiet passages sit at -45…-70 LUFS where 16-bit quantisation noise would bias spectral metrics),
`<name>.png`, and `<name>.json`.

## Snippet API

A snippet is an ES module served to the harness page (`await import('/src/…')` works as in the app):

- **Standalone (`snippet` command):** `export default async function (api)` receives `{ context, destination, engine, modules, mark, seconds, offline }`. Connect to `engine.busInput('cue' | 'music')` to hear the shipped master/limiter chain, or `destination` to bypass it. Offline snippets must schedule everything before returning.
- **Catalog A/B (`<target> --snippet file.js`):** Optional `export async function before(api)` runs before `AmbientAudioController` constructs (for prototype patching); default export runs right after audio starts with `{ context, destination, engine, controller, world, eventBus, modules, mark, seconds }`.

## Files

| Path | Role |
| --- | --- |
| `probe.mjs` | Local audio gate CLI (`npm run audio:probe`), pool, verdicts, baseline comparison |
| `tools/audio-capture.mjs` | Manual listening harness CLI, capture orchestration, `INDEX.md` writer (`--help` prints `## Listening harness`) |
| `score-analyzer.mjs` | Songbook composition gate (`node scripts/audio/score-analyzer.mjs`, exits 1 on failure) and MUS-18 analyzer |
| `lib/units-*.mjs` | Probe checks grouped by transport, signals, music and listening options |
| `lib/probe-*.mjs`, `lib/soak.mjs` | Probe runners: virtual scenes (`probe-virtual`), live app (`probe-app`), transport/air (`probe-transport-air`), gallery/ladder/captions (`probe-gallery`), music stems/percussion (`probe-music`), Wave-7 options (`probe-listening-options`), and 20-min soak (`soak`) |
| `lib/checks.mjs` | Pure judges unit-tested in `scripts/tests/audio-probe-*.test.mjs` |
| `lib/scenes.mjs`, `lib/virtual.mjs`, `lib/music-sim.mjs` | Named probe scenes, virtual-clock runner, and headless Node `Sequencer` simulator |
| `lib/targets.mjs`, `lib/capture.mjs`, `lib/timeline.mjs`, `lib/analyze.mjs`, `lib/plot.mjs`, `lib/server.mjs` | Harness target catalog, PCM transfer/splice, wall-clock alignment, BS.1770/spectral analyzer, Chromium PNG plotter, loopback static server |
| `lib/evensong-grammar.mjs`, `lib/dsp.mjs`, `lib/format.mjs` | Evensong invariants, shared FFT/biquads/Welch PSD, report formatting |
| `page/` | Browser harness pages: `init.js` (seed, tap, HAR-4 lint), `harness.html`, `runtime.js`, `scene.js`, `virtual-clock.js`, `virtual.html`, `virtual.js`, `music.js`, `probe-app.js` |
| `metrics/`, `fixtures/` | Pure Node metric libraries (`discrim`, `cuebands`, `levelmap`, `session-metrics`, `amb-metrics`, `musl-measure`) and `scn-plans.mjs` |
| `baselines/` | Committed `scenes.json` (`--update`); opt-in `soak.json` (`--soak --update`, not committed) |
| `tools/snippets/` | Example snippet (`example-glass-bell.js`) |
