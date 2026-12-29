# Audio Probe Check Reference and Harness Internals

Detailed check definitions, virtual-clock mechanics, capture methods, fidelity notes, JSON metrics, and PNG reading guide for `scripts/audio/`. For operator quickstart and CLI usage, see [`README.md`](README.md).

## Virtual clock (HAR-1)

The level, margin, switch, duck, music, and sync checks render the **shipped** controller and directors on an `OfflineAudioContext` (`page/virtual.html`, `page/virtual.js`, `lib/virtual.mjs`). `page/virtual-clock.js`, injected before any app module, replaces `setTimeout`/`setInterval`/`requestIdleCallback` (and their clears), `Date.now`, `new Date()`, and `performance.now` with one virtual millisecond clock; `Math.random` is seeded by `page/init.js` and `Rng.js` is seeded via `setRngSeed(seed)`.

`window.AudioContext` hands the engine one prepared offline context (with `state`/`resume`/`suspend`/`close` shimmed), so `AmbientAudioController` enables as a click would, loading the limiter worklet and building the full graph. The render suspends every 512 frames (10.7 ms); each step advances the virtual clock, fires due timers as separate tasks, and awaits tracked async work (`audioWorklet.addModule`, offline bakes, `decodeAudioData`) before resuming. Two renders with the same seed agree within floating-point noise (`determinism`: Δ LUFS-I 0.000 LU, max |Δ| ≈ 1e-9…1e-8), and a minute of the Town band renders in ~1 s.

- **Hidden tab (`freezeOnSuspend`):** Used by `pause` scenes; while the context is suspended, the audio clock freezes while the virtual clock runs on.
- **Stems (HAR-5):** Extra destination channels via a channel merger, sample-aligned with program: `music` post-duck (`engine._busOut('music')`), `cue` (`engine.busInput('cue')`), `limiterIn`/`limiterOut`, and `airWet` (`engine.airReturns.wet`). Stem levels are reported output-referred (+ `PROGRAM_TRIM_DB` and volume step gain).
- **Sound off and captions (`runSilent`):** Builds the controller without an `AudioContext` and steps the virtual clock, exercising the signal route (1 Hz ladder timer, captions via per-setting real `Toast` instances, published scores) at ~1 hour/second.
- **Music probe (`page/music.js`):** Patches `Sequencer` to record `observe()` marks (`note`, `perc`, `start`/`end`, `loop`/`chunk`/`interlude`, `rendition`, `breath`, `cadence`, `arrangement`, `stinger`, `nightfall`), director calls, `MusicClock` frames, seat stems (`seat:<name>`), per-note node constructions (`countNodes`), and AudioParam automation (`stopLint`, S8 ≤ −60 dB re peak). `lib/music-sim.mjs` runs `Sequencer` headless in Node (8 hours in ~1 s).
- **Timer and source accounting:** `page/virtual-clock.js` tags every timer by its first app call-site frame, times synchronous callbacks on the real clock, logs every `start()` with context state and buffer identity, and traces node→node connections to the cue or music bus.
- **Scene driving (`lib/scenes.mjs`, `page/scene.js`):** Starts from a calibrated stored profile (`bgm` unless `signals`, standard volume step 6, `claudeville.sound.calibration = 2`), discards `warmup` seconds, and emits real `eventBus` events after mutating synthetic agent statuses while respecting CueKit cooldowns and governor budgets.

## Probe check reference

Each check prints `PASS`, `FAIL`, `INFO`, or `WARN`. Targets come from `Loudness.js` and the acceptance criteria; committed baselines (`baselines/scenes.json`) measure drift independently.

### Virtual-clock checks

| Check | What it asserts |
| --- | --- |
| `scenes` | S2 Town band row at standard step: Town band busy (6 working, 3 min arrivals, needs-you, error, recovery, rate limit) at −31 ± 1 LUFS-I with band stem ST max ≤ −28. INFO: TP, LRA, limiter GR, HAR-5 stem levels, level map (2–5 kHz share, S/M, correlation, mono fold, laptop loss). |
| `margins` | HAR-3: needs-you, error, and limit (3 placements per lane over Signals, Town band, and busy Town band). Median margin (program M max over `[t, t+2.5s]` vs preceding 3 s energy mean) within S2 window; spectral rise ≥ 6 dB in 0.5–4 kHz over music (≥ 5 dB for error over busy band) or ≥ 6 dB in two ⅓-octave bands over Signals; urgent limiter GR ≤ 3 dB. Upper margin ceiling exempt over Signals' −80 LUFS silence floor. |
| `limiter` | 1.1: at full slider, +12 dBFS input burst (1 kHz sine, then noise) holds worklet at `LIMITER_CEILING_DBFS` (+0.1 dB) and ≤ −1 dBTP, and native fallback (`__claudevilleAudioNoWorklets`) at ≤ −0.9 dBFS sample peak; −20 dBFS sine passes both at 0 ± 0.2 dB. |
| `switch` | Must-never 12: Signals → Town band at 15 s and back at 30 s over `SIGNALS_FADE_SEC` (0.8 s). Leaving band: 4 s post-switch momentary never exceeds pre-switch p90 + 3 dB, 100 ms post-fade peak ≥ 20 dB under pre-switch 2 s, reaches < −80 dBFS within 4 s, no 10 ms click (> −90 dBFS rising > 6 dB over prior 3 blocks). Entering band: no rise > 3 dB over settled p90 and audible (> −60 dBFS) by fade end. |
| `ducks` | 1.3: union of all `engine.duck` windows (including attack/release and cancellations) on the music bus ≤ 5 % of the Town band busy scene, with ≥ 1 window. |
| `avsync` | HAR-12: published live notes vs cue-stem onsets: median |Δ| ≤ 20 ms, p95 ≤ 40 ms. Three retired arrivals publish carrying notes at declared body accents (±15 ms) with captions, 0 synth starts, and 0 duck requests. |
| `determinism` | Town band busy and Signals busy rendered twice agree within 0.2 LU. |
| `baseline` | Every scene LUFS-I, ST max, and lane median margin within ±1.5 of `baselines/scenes.json` (`--update` merges and rewrites). Drift check only; never passes a failed target. |
| `transport` | 2.1 (S4, ENG-8), 10 min busy island (stack capture off): 0 underruns, furthest committed horizon ≤ 1.5 s, exactly one timer site (`Transport.js`) starts continuous sources (discrete cue voices exempt), tick cost ≤ 0.5 ms p95, ≤ 1.5 ms p99.5, and ≤ 10 ms max real main-thread time. |
| `pause` | 2.1 pause in place (Signals and Town band): 120 s hidden at 30 s → context suspended, 0 starts while suspended, none placed in the past on resume, first resumed second ≤ prior steady onset rate + 1, Town band resumes same piece. |
| `air` | Day/night IR T60 at 1 kHz: 1.1 ± 0.15 s / 1.55 ± 0.2 s; 4 kHz decay ≤ 0.8 × 1 kHz decay; needs-you wet vs dry ≤ −14 dB; air adds ≤ 1 LU to busy Town band; retired arrival yields silent score + caption with 0 synth starts and 0 ducks. |
| `bank` | 2.6 (S8): `engine.bank.stats()` within every `MEMORY_BUDGET` row and `totalBytes`; every SampleBank idle slice ≤ 5 ms real main-thread time. |
| `discrim` | Five live cue voices distinguish signal families in ≥ 2 of contour, rhythm, and timbre; fixed figures match day and night. All 18 retired cue kinds keep score pitches, offsets, source identity, and captions with 0 synth starts and 0 ducks. |
| `ladder` | 3.3 (D6, S7): 61 min silent run (`runSilent`) matches schedule (needs-you L1 → L2@2m → L3@6m → L4@15m,30m → L2@60m; errors capped at L3; quota L1 + one L2), reminders ≥ 120 s apart and ≤ 12/hr, each captioned; acknowledged suppresses 10 min. Sound on (Signals and Town band): L2 ≥ 4 LU under L1, L3 GR ≤ 3 dB. Hidden tab wakes render reminders at 2, 6, 15 min within 60 s. |
| `cluster` | SIG-10: six simultaneous needs-you (and six errors) in Signals vs one: 4 s program M-max within +1 LU of single call, all 6 captioned, urgent GR ≤ 3 dB. |
| `outcomes` | World and Dashboard producers emit silent outcome cues respecting failure cap and ignoring successful tool exits; release crown aligns carrying note within 15 ms with 0 synth starts and 0 ducks. |
| `captions` | 3.8 (HAR-13): 22 cue kinds across Signals and Town band, sound on and off (`runSilent`), across 4 Toast settings (`auto`, `signals`, `events`, `all`): signals always, outcome/routine on `events`/`all` (and default only with sound on), scenery on `all` + sound on, digest never. Sound off at default shows no outcome or scenery caption. |
| `honesty` | Must-never 13: no two urgent scores for different agents share two note times within 5 ms (cluster); stale agents (`signalStale`, `freshness.state: 'stale'`, `resident`) produce no sounding signal score. |
| `quietmix` | 5.6 (D3): blurred 20–40 s against an unblurred twin of the same seed on the music stem (0.1 s blocks): −3 ± 1 dB while blurred and back within 1 dB ≤ 1 s after focus. |
| `musicstems` | 6.2 (MUSL-2, MUSL-3, MUSL-10, HAR-11): every piece of `PIECES` × day (`13:00`) and night (`22:30`), Isle Band (2 renders per piece), full band over busy island, per-seat stems over first 16-bar rendition. Re lead: bass −3.5 ± 1.5, counter −6 ± 2, engine −8 ± 2, percussion −14 ± 3 LU; every admitted seat ≥ −15 LU and under lead; each seat played solely by `Voicings.voicingFor` (C4); each band step ≥ +30 % onsets or ≥ 3 dB in some octave band (63 Hz–8 kHz). Gates on `PLAYLISTS` combinations (other phase is INFO). |
| `isleband` | 6.1 (MUSL-1, D2), from the `musicstems` renders (music bus + `airWet`): laptop-model loss (4th-order 200 Hz HPF) ≤ 1.5 LU, S/M −16…−9 dB, mono fold loss ≤ 1 LU day and night; night 2–5 kHz share ≥ 4 dB under day; ≤ 4 node constructions per note (after player init); resident music bytes ≤ `MEMORY_BUDGET.music`. |
| `nightmusic` | 6.3 (MUSL-4): every night render keeps lead ≤ A5 (night pieces gated; day pieces INFO) and every stopped music voice ≤ −60 dB re peak at stop (stop lint). |
| `score` | 6.5 (MUS-18, `score-analyzer.mjs`): 0 melody–bass parallel fifths/octaves in every stem render; 0 % routine cue clash over sounding chord; 8 hours headless (`lib/music-sim.mjs`) has no two identical 16-bar renditions of a piece < 60 min apart. |
| `townband` | 6.7 (SCN-7, MUS-7, MUS-9, S7, must-never 10): 60-min Town band session (12 kHz): no piece repeat within 6 min (4 if < 4 day pieces), ≥ 1 breath/interlude per 10 min, breath 1.4 ± 0.05 s, music duty ≥ 85 %, interludes ≤ 15 %, tonal re-heard ≤ 25 % per 10-min window, ≤ 12 loops/piece/hr, LUFS-I −31 ± 1, needs-you margin from 48 kHz `margins` render; waiting cadence compiles deceptive phrase ends while open and lands home on answer. |
| `percussion` | 6.9 (SIG-16, MUS-16, D4): 10-min density sweep: Spearman ≥ 0.7 between normalized kit hits/bar and read workshop density; 0 hits after density empties (+1.5 s horizon); percussion stem −14 ± 3 LU re lead; rain at 30 s switches arrangement on next uncommitted chunk boundary. |
| `signals` | 7.2 (UX-3): busy stretch in Signals (answered at 70 s and left open to L2 at 2 min): every 400 ms window outside a sounding cue (−50 ms to +6 s) < −80 dBFS; needs-you peak ≥ 20 dB above floor; arrivals captioned, not sounded (< −80 dBFS). |
| `awaken` | 7.4 (UX-5, SCN-8): first enable in Town band, needs-you at 26 s, Off at 33 s, Town band at 35 s: exactly one `audio:awakened`, awakening cue-stem M max ≥ 12 LU under needs-you, 4 s post-enable ST within ±3 dB of 10–25 s steady mean. |
| `listening` | 7.7: Mono vs Speakers within ±0.5 LU with identical Mono channels; Soften extends first awakening bell attack ≥ 22 ms (5 ms RMS windows), scales error duck to 0.7 ± 0.05×, keeps needs-you within ±0.2 LU. |

### Live-app checks (isolated server, real TopBar)

Run sequentially after virtual renders on `startIsolatedServer()` at `/?sim=1` with `page/init.js` + `page/probe-app.js` and wall-clock tap alignment (`lib/timeline.mjs`):

| Check | What it asserts |
| --- | --- |
| `lint` | HAR-4 envelope lint on offline live cue gallery and realtime `bgm-night-to-signals`: ≥ 1 source started, 0 envelope hazards. |
| `routing` | Must-never 2: errored agent emits only `distress`, rate-limited only `limit`, never `summons` (both `attention:raised`-first, `distress:watchtower`-first, and live sim producers). |
| `away` | Must-never 4: after real TopBar click (`--autoplay-policy=user-gesture-required`), needs-you 5 s into absence sounds (≥ +10 LU over 3 s bed when hidden/background=signals; ≥ −60 dBFS on cue bus with running context on plain blur per D3). |
| `resume` | Must-never 5 (runs with `away`): `contextState === 'running'` within 1 s after blur→focus and hide→show. |
| `ceremony` | Must-never 6: `team-gather` sim over empty island yields exactly one `council` cue within 15 s. |
| `continuity` | 2.1: 3 s blur → focus in Town band keeps same piece (`nowPlaying`) and 0.3 s post-focus momentary level within 6 dB of pre-blur 3 s. |
| `fps` | 2.4 (`perf-12-agents`): alternating 15 s off/on/off/on segments; p95 sound on − off ≤ 0.1 ms (prints INFO if the two off segments already differ by ≥ 0.1 ms on a busy host). |
| `awakening` | 7.4 (fresh profile): first note click opens presets, Town band radio press produces first program sample > −70 dBFS within ≤ 150 ms (worklet load included); off/on emits no second `audio:awakened`. |
| `captionprobe` | C-UX3 / S3 (fresh profile, sound never enabled): needs-you and error through live producers each show a caption toast naming the agent within 4 s. |

## The realtime soak (`--soak`, SCN-9)

```sh
node scripts/audio/probe.mjs --soak                    # ≈ 21 min: Signals + Town band, 10 min each
node scripts/audio/probe.mjs --soak --soak-seconds 60  # short smoke (reported, not gated/compared)
node scripts/audio/probe.mjs --soak --update           # record baselines/soak.json
```

Records 10 realtime minutes of `fixtures/scn-plans.mjs` per preset on the full isolated app, reporting `metrics/session-metrics.mjs` (LUFS-I, LRA, silence share, music on-time, tonal re-hearing, cue density), gating ducked time ≤ 5 %, and reporting HAR-12 renderer lag (`cueScoreDiagnostics()`). When `baselines/soak.json` exists, two full soaks must agree within 1 LU (integrated), ±3 pts (music on), and ±5 pts (re-heard).

## Metric libraries and fixtures

Pure Node modules operating on Float32 stereo channels (`lib/dsp.mjs` supplies shared FFT, RBJ biquads, and Welch PSD):

| Module | Functions |
| --- | --- |
| `metrics/discrim.mjs` | `cueFeatures`, `differs` (S1 opening-interval contour), `differsRound1`, `discriminationMatrix`, `semitonesFromA4` |
| `metrics/cuebands.mjs` | `cueBandRise` (⅓-octave rise and duck hole), `presenceRise`, `thirdOctavePower` |
| `metrics/levelmap.mjs` | `levelMap`: K-weighted band shares, 2–5 kHz share, S/M, correlation, mono fold, laptop loss, quiet share |
| `metrics/session-metrics.mjs` | `sessionMetrics` (silence, tonal/n-gram re-hearing, music on-time, cue density), `writeSsmPng` |
| `metrics/amb-metrics.mjs` | `repetition` (autocorrelation, ICC), `rt60` (Schroeder T20/octave, C80), `wetDry`, `autocorrelation`, `icc` |
| `metrics/musl-measure.mjs` | `musicMeasure`: LUFS, laptop Δ, 2–5 kHz share, holes/min, momentary spread |
| `fixtures/scn-plans.mjs` | SCN session and moment plans (`busySessionActions`, `PLANS`) |

## Capture methods (`audio-capture.mjs`)

| Method | Used for | Mechanism |
| --- | --- | --- |
| `offline` | Every `cues*` target | Real `AudioEngine` on `OfflineAudioContext`; cues fire through `CueKit._playAccepted` with `laneForCueKind` (governor bypassed) using `suspend()/resume()`. |
| `realtime` | Town band, Signals, switches | `page/harness.html` with `--autoplay-policy=no-user-gesture-required`, synthetic world, real `AmbientAudioController` enabled via click + `setPreset(..., { fromUser: true })`. |
| `app-realtime` | `fidelity/app-live-sim-day` | Full app on `startIsolatedServer()` at `/?sim=1` enabled via `#topbarSoundToggle` + Town band radio; cross-checks the renderer-free harness. |

- **Destination tap (`page/init.js`):** Wraps `AudioNode.prototype.connect` to tee `ctx.destination` into an AudioWorklet recorder tracking `currentFrame`. Headless Chromium render-quantum skips are spliced cleanly and recorded in `capture.gaps`/`droppedFrames`/`gapTimes`. Chunk arrival times (`collect().chunkTimes`) align captures onto the wall clock in `lib/timeline.mjs`. Swallows browser-originated (`isTrusted`) window blurs while passing probe-dispatched blurs.
- **Envelope lint (HAR-4):** Tracks earliest `setValueAtTime` per `AudioParam` and flags any source `start()` feeding a GainNode still at default 1 before its first near-silent event (`capture.hazards`, `ENVELOPE HAZARD` in `INDEX.md`, `lint` in probe).
- **Phase isolation:** Realtime captures write WAVs only while pages run; analysis, plotting, offline cues, and app renders run afterward so measurement CPU never competes with audio threads.

## Fidelity notes

- **Seeded randomness:** Mulberry32 (`0x5eed`) seeds `Math.random`; virtual pages seed `Rng.js` (`setRngSeed`). Realtime timer interleaving still jitters by milliseconds (`fidelity/repeat-bgm-willowbrook-steady`); `app-live` is unseeded.
- **Selection pins:** `page/scene.js` `pinSequencer` pins pieces via `Sequencer.pin({ piece })` on start. BGM targets capture loop 2 (post-warmup level slew), except `bgm-willowbrook-summons-arrival` (loop 1).
- **Frame pressure:** Renderer-free harness has no `__claudeVillePerf.frameHealth` (pressure reads 0); `app-live` records real pressure in `capture.finalState`.
- **Output levels:** Absolute at engine output at standard volume step 6 (−14.4 dB post-limiter), unless target name includes `vol100` (step 10, unity). OS/device gain is unmodelled.
- **Headless sink:** 48 kHz (~2.98 s audio / 3.00 s wall, 16 ms reported latency). Check `capture.gaps` before trusting fine timing; re-run with `--jobs 1` if a gap lands on a target event.

## Render JSON metrics (`metrics`) and PNG layout

| Key | Definition |
| --- | --- |
| `loudness.integratedLUFS` | ITU-R BS.1770-4 (K-weighted, 400 ms / 100 ms hop, −70 abs / −10 rel gate; 997 Hz @ −20 dBFS → −20.0) |
| `loudness.shortTermMaxLUFS`, `momentaryMaxLUFS` | Ungated max of 3 s / 400 ms windows (100 ms hop) |
| `loudness.loudnessRangeLU` | EBU Tech 3342 LRA from short-term values |
| `peak.samplePeakDBFS`, `truePeakDBTP`, `clippedSamples` | 4× windowed-sinc true peak around > half-peak samples; clipped = `\|x\| ≥ 0.999` |
| `rmsDBFS`, `crestFactorDB` | Whole-render RMS (both channels); crest = sample peak / RMS |
| `octaveBandRmsDBFS` | Welch PSD (8192 Hann, 50 %), mid channel, 63 Hz…16 kHz |
| `spectralCentroidHz` | Mean/SD centroid (2048/1024) over frames > −70 dBFS; `activeSeconds` above floor |
| `stereo` | L/R correlation, side/mid energy ratio (dB, −120 = mono), L-R balance |
| `onsets` | 7-band rise detector (> 7 dB, 60 ms min gap); `times`, `perMinute`, `pitches` (85 ms post-onset peak in 60–5000 Hz) |
| `chroma` | Normalized 80–4200 Hz pitch-class energy (`top` = 5 strongest) |
| `markerMetrics` | Per `event` marker: max momentary in `[t, t+2.5s]` vs energy mean of `[t-3s, t)` → `marginLU` (meaningful on realtime renders only) |
| `voices` | `maxConcurrentSources`, `sourceStartsPerMinute`, `startsByKind` (`O` osc, `A` buffer), `continuousSources` |

**Reading the PNG:** Header shows title and headline metrics; dashed vertical markers (pink = events, violet = BGM loops/chunks, orange = world actions). Top panel: mid-channel log spectrogram (30 Hz–20 kHz, fixed −120…−30 dB scale, A1…A8 ticks on right, yellow onset ticks along bottom). Middle: L (up) / R (down) peak envelope (−72…0 dBFS). Bottom: momentary (green) and short-term (yellow) loudness (−70…−10 LUFS) with dashed white integrated line.
