#!/usr/bin/env node
// The audio probe: a LOCAL maintainer gate (not part of validate:quick or
// CI). See scripts/audio/README.md "The probe".
//
//   npm run audio:probe
//   node scripts/audio/probe.mjs [--quick | --only a,b] [--jobs N] [--seed N] [--out dir]
//                                [--no-worklets] [--update] [--soak [--soak-seconds N]]
//
// Renders the shipped controller on a virtual audio clock and runs the
// live-app checks. Every FAIL sets exit code 1.
//   scenes       S2's Town band row (Loudness.js) at the standard step, the
//                band stem's ST max; HAR-5 stems and the level map
//   margins      three urgent lanes over the Town band, busy Isle Band and
//                Signals: median of three placements, spectral rise and GR
//   limiter      a +12 dBFS burst → the worklet's LIMITER_CEILING_DBFS (+0.1)
//                and ≤ −1 dBTP, the native fallback ≤ −0.9 dBFS; static gain
//                0 ± 0.2 dB on both
//   switch       must-never 12: Signals ↔ Town band over the 0.8 s fade —
//                out: no bump, faded ≥ 20 dB by its end, silent, no click;
//                in: no bump, the band heard by the fade's end
//   ducks        ducked time ≤ 5 % of the music bus (Town band busy)
//   avsync       published vs heard live notes, plus the silent arrival's
//                carrying note at its declared accent
//   determinism  two renders of one scene agree within 0.2 LU (Town band,
//                Signals)
//   baseline     scene and margin numbers within tolerance of the committed
//                baselines/scenes.json (--update rewrites it); drift only —
//                a baseline never passes a target that failed
//   transport    2.1: Transport diagnostics over 10 min (underruns 0,
//                horizons), exactly one timer places sound, tick cost
//   pause        2.1: 120 s hidden → nothing starts while suspended, the
//                first second after resume ≤ steady rate + 1, same piece
//   air          2.4: IR T60 at 1/4 kHz day and night, D/R at d = 0 / 1,
//                urgent wet re dry, what the air adds to the Town band
//   bank         2.6: resident bytes vs MEMORY_BUDGET, bake slices ≤ 5 ms
//   discrim      live cue timbre and pitch; retired score and caption parity
//   ladder       3.3: 61 min sound off per family (D6 schedule, S7 caps,
//                Toast captions), acknowledgement, held trim (sound on, in
//                Signals and over the Town band), hidden-tab wakes within 60 s
//   cluster      SIG-10: six same-tick raises within +1 LU of one call
//   outcomes     3.4: push, exit 0 silence, failure cap, turn done, dispatch,
//                return, release; a Dashboard fixture
//   captions     3.8 (HAR-13): caption/sound parity per caption setting,
//                both presets, sound on and off
//   honesty      must-never 13 (phase-locked urgent bells, stale-data sound)
//   quietmix     5.6 (D3): blur in the Town band −3 dB, focus restores in ≤ 1 s
//   musicstems   6.1–6.3, 6.5: every piece (PIECES) day and night, Isle
//                Band, in its own arrangement; isleband, nightmusic and score
//                read the same stem matrix
//   townband, percussion, signals, awaken, listening   Waves 6–7 (below)
//   lint, routing, away (+ resume), ceremony   the Wave-0 checks (live app)
//   continuity   2.1: blur 3 s → focus keeps the Town band piece and level
//   fps          2.4: app frame total p95, sound on vs off (realtime)
//   awakening, captionprobe   7.4 / 3.8 through the real TopBar (live app)
// --soak: the realtime app session instead (SCN-9, 10 min, both presets);
// see lib/soak.mjs.
import fs from 'node:fs';
import path from 'node:path';
import { transportUnits, judgeBankRows } from './lib/units-transport.mjs';
import { signalUnits } from './lib/units-signals.mjs';
import { musicUnits } from './lib/units-music.mjs';
import { quietMixUnits, listeningUnits } from './lib/units-listening.mjs';
import { startIsolatedServer } from '../smoke/support/isolated-server.mjs';
import { analyzeSongbook } from './score-analyzer.mjs';
import { validateEvensongGrammar } from './lib/evensong-grammar.mjs';
import { composeEvensong } from '../../claudeville/src/presentation/shared/audio/bgm/Evensong.js';
import { launchChromium } from '../smoke/support/chromium.mjs';
import { startStaticServer, AUDIO_DIR } from './lib/server.mjs';
import { writeWavFloat } from './lib/analyze.mjs';
import { BACKGROUND_ARGS, DEFAULT_SEED, HARNESS_CHROME_ARGS } from './lib/capture.mjs';
import { fmt, signed } from './lib/format.mjs';
import {
    BASELINE_TOLERANCE, BUSY_BAND_ERROR_BAND_RULE, CROWN_SYNC_MS, compareBaseline, energyMeanLufs, judgeDuckedTime,
    judgeLane, judgeSceneTargets, median, WAVE7_LIMITS, SWITCH_LIMITS,
} from './lib/checks.mjs';
import { MARGIN_BEDS, MARGIN_LANES } from './lib/scenes.mjs';
import { retiredAccentRows } from './lib/probe-gallery.mjs';
import {
    avSyncRows, duckRows, limiterUnitRows, makeRenderer, marginRows, outputGainDb,
    renderLimiterUnit, sceneLevelMap, sceneMetrics, sceneSpec, stemReport, switchRows,
} from './lib/probe-virtual.mjs';
import {
    appAwakeningUnit, appBusyUnit, appCaptionUnit, appCeremonyUnit, appContinuityUnit, appFrameCostUnit,
    judgeAwakening, judgeBusy, judgeCaption, judgeCeremony, judgeContinuity, judgeFrameCost,
    lintUnits,
} from './lib/probe-app.mjs';
import { loudness } from './lib/analyze.mjs';
import { runSoak } from './lib/soak.mjs';
import { AUDIBILITY_WINDOWS, LIMITER_CEILING_DBFS, LOUDNESS_TARGETS, PROGRAM_TRIM_DB, STANDARD_VOLUME_STEP } from '../../claudeville/src/presentation/shared/audio/Loudness.js';
import { SIGNALS_FADE_SEC } from '../../claudeville/src/presentation/shared/AmbientAudioController.js';

const APP_CHROME_ARGS = ['--autoplay-policy=user-gesture-required', ...BACKGROUND_ARGS];
const BASELINE_FILE = path.join(AUDIO_DIR, 'baselines/scenes.json');
const DETERMINISM_LU = 0.2;
const AV_SYNC = { medianAbsMs: 20, p95AbsMs: 40 };
const SWITCH_ROWS_WANTED = 2;
// 1.1: a +12 dBFS burst leaves the native fallback at or under this.
const FALLBACK_MAX_DBFS = -0.9;

// ------------------------------------------------------------------ cli ----
function parseArgs(argv) {
    const out = {};
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        if (a.startsWith('--jobs=')) {
            out.jobs = a.slice(7);
            continue;
        }
        if (!a.startsWith('--')) throw new Error(`unexpected argument ${a}`);
        const next = argv[i + 1];
        if (next == null || next.startsWith('--')) out[a.slice(2)] = true;
        else { out[a.slice(2)] = next; i++; }
    }
    return out;
}

const args = parseArgs(process.argv.slice(2));
const JOBS = Number(args.jobs ?? 2);
if (!/^[1-9]\d*$/.test(args.jobs ?? '2') || !Number.isSafeInteger(JOBS)) throw new Error('--jobs requires a positive integer');
const SEED = args.seed != null ? Number(args.seed) : DEFAULT_SEED;
const NO_WORKLETS = Boolean(args['no-worklets']);
const UPDATE = Boolean(args.update);
const PIECE_FILTER = args.pieces ? String(args.pieces).split(',').map(s => s.trim()).filter(Boolean) : null;
let SHARD = null;
if (args.shard) {
    const m = /^([1-9]\d*)\/([1-9]\d*)$/.exec(String(args.shard));
    if (!m || Number(m[1]) > Number(m[2])) throw new Error('--shard requires i/n (1-based)');
    SHARD = { index: Number(m[1]) - 1, total: Number(m[2]) };
}
const VIRTUAL_CHECKS = ['scenes', 'margins', 'limiter', 'switch', 'ducks', 'avsync', 'determinism', 'baseline', 'transport', 'pause', 'air', 'bank', 'discrim', 'ladder', 'cluster', 'outcomes', 'captions', 'honesty', 'quietmix', 'musicstems', 'isleband', 'nightmusic', 'score', 'townband', 'percussion', 'signals', 'awaken', 'listening'];
const APP_CHECKS = ['lint', 'routing', 'away', 'ceremony', 'continuity', 'fps', 'awakening', 'captionprobe'];
const ALL_CHECKS = [...VIRTUAL_CHECKS, ...APP_CHECKS];
const HEADLESS = ['songbook', 'townbandhours', 'evensong'];
const QUICK = [...HEADLESS, 'limiter', 'honesty', 'lint'];
if (args.quick && (args.only || args.soak || args.update)) throw new Error('--quick cannot be combined with --only, --soak or --update');
const KNOWN = [...ALL_CHECKS, ...HEADLESS];
const ONLY = args.quick ? QUICK : args.only ? String(args.only).split(',').map(s => s.trim()) : ALL_CHECKS;
for (const name of ONLY) if (!KNOWN.includes(name)) throw new Error(`unknown check "${name}" (known: ${KNOWN.join(', ')})`);
const OUT = args.out ? path.resolve(String(args.out)) : null;
const has = name => ONLY.includes(name);

const t0 = Date.now();
const stamp = () => `${((Date.now() - t0) / 1000).toFixed(0).padStart(4)} s`;
const log = (...a) => console.log(stamp(), ...a);
const results = [];
const timings = [];
function verdict(check, pass, detail) {
    results.push({ check, pass, detail });
    console.log(`${stamp()} ${pass ? 'PASS' : 'FAIL'}  ${check}  ${detail}`);
}
function info(check, detail) {
    results.push({ check, pass: null, detail });
    console.log(`${stamp()} INFO  ${check}  ${detail}`);
}
const reporter = { seed: SEED, only: ONLY, out: OUT, verdict, info, log };

// Numbers kept in the baseline, keyed `scene:<name>` / `margin:<bed>:<lane>`.
const summary = {};

// With --out, every rendered scene's program is kept as a WAV.
const kept = new Set();
function keep(name, r) {
    if (!OUT || kept.has(name)) return;
    kept.add(name);
    fs.mkdirSync(OUT, { recursive: true });
    writeWavFloat(path.join(OUT, `scene-${name.replace(/[^\w-]+/g, '-')}.wav`), r.program.L, r.program.R, r.sr);
}

// --------------------------------------------------------- virtual units ----
function virtualUnits(render, browser, baseUrl, bank, clusters) {
    const units = [];
    const scene = async (name) => {
        const r = await render(name, sceneSpec(name));
        keep(name, r);
        return r;
    };
    const wantScenes = has('scenes') || has('baseline');
    if (wantScenes) {
        units.push({
            name: 'scenes (Town band)',
            async run() {
                const name = 'townBand';
                const r = await scene(name);
                const m = sceneMetrics(r);
                const stems = stemReport(r);
                m.bandStemStMax = stems.stems.music.stMax;
                summary[`scene:${name}`] = { lufsI: m.lufsI, stMax: m.stMax };
                info('scenes', `${name}: LUFS-I ${fmt(m.lufsI)}, ST max ${fmt(m.stMax)}, LRA ${fmt(m.lra)} LU, TP ${fmt(m.truePeakDbtp)} dBTP${m.grMaxDb != null ? `, limiter GR max ${fmt(m.grMaxDb)} dB` : ''} (${m.limiterKind}, rendered ${fmt(m.renderMs / 1000)} s); errors ${r.errors.length}${r.errors.length ? `: ${r.errors.slice(0, 2).join(' | ')}` : ''}`);
                if (!has('scenes')) return;
                for (const row of judgeSceneTargets({ [name]: m })) verdict('scenes', row.pass, `${row.scene}: ${row.detail}`);
                info('scenes', `HAR-5 stems, Town band busy (LUFS-I at the output; share of program energy): ${Object.entries(stems.stems).map(([k, v]) => `${k} ${fmt(v.lufsI)} (${signed(v.shareOfProgramDb)} dB)`).join(', ')}`);
                const lm = sceneLevelMap(r);
                info('scenes', `Town band busy level map: 2–5 kHz ${fmt(lm.presenceSharePct)} % of K-weighted energy, S/M ${fmt(lm.sideMidDB)} dB, corr ${fmt(lm.corr, 2)}, mono fold ${fmt(lm.monoLossLU)} LU, laptop ${fmt(lm.speakerLossLU)} LU`);
            },
        });
    }
    // Uncached one-off renders: each is reduced to numbers inside its unit,
    // so its PCM never outlives it.
    const renderOnce = async (key, spec, { program = true } = {}) => {
        const r = await render(key, spec, { program: Boolean(OUT) || program });
        keep(key, r);
        return r;
    };
    // HAR-3: each lane over each probe bed from its own render (the bed
    // under a placement depends on the cues before it; lib/scenes.mjs
    // marginScene), reduced to its rows and, over the band, the band each
    // placement meets; shared by margins and townband.
    const laneMemo = new Map();
    const bandBefore = (r, rows) => rows.filter(x => Number.isFinite(x.at)).map((x) => {
        const m = r.stems.music;
        const lou = loudness(m.L.subarray(Math.round((x.at - 3) * r.sr), Math.round(x.at * r.sr)), m.R.subarray(Math.round((x.at - 3) * r.sr), Math.round(x.at * r.sr)), r.sr);
        return energyMeanLufs(lou.momentaryCurve.map(([, v]) => v)) + outputGainDb(r);
    });
    const marginLane = (bedName, lane) => {
        const key = `margin:${bedName}:${lane}`;
        if (!laneMemo.has(key)) {
            laneMemo.set(key, renderOnce(key, sceneSpec(key)).then(r => {
                const rows = marginRows(r, bedName);
                const bandLufs = MARGIN_BEDS[bedName].bed === 'music' ? bandBefore(r, rows).filter(Number.isFinite) : [];
                return { rows, errors: r.errors, bandLufs };
            }));
        }
        return laneMemo.get(key);
    };
    const marginBed = async (bedName, lanes = MARGIN_LANES) => {
        const each = [];
        for (const lane of lanes) each.push(await marginLane(bedName, lane));
        return { rows: each.flatMap(x => x.rows), errors: each.flatMap(x => x.errors), bandLufs: each.flatMap(x => x.bandLufs) };
    };
    if (has('margins') || has('baseline')) {
        for (const bedName of Object.keys(MARGIN_BEDS)) {
            units.push({
                name: `margins over ${bedName}`,
                async run() {
                    const { bed: ctx, busy, silent } = MARGIN_BEDS[bedName];
                    const { rows, errors, bandLufs } = await marginBed(bedName);
                    for (const lane of MARGIN_LANES) {
                        const placements = rows.filter(x => x.lane === lane);
                        const bandRule = busy && lane === 'error' ? BUSY_BAND_ERROR_BAND_RULE : AUDIBILITY_WINDOWS.urgentBandRule;
                        const j = judgeLane(lane, ctx, placements, { ceilingExempt: Boolean(silent), bandRule });
                        summary[`margin:${bedName}:${lane}`] = { margin: j.margin };
                        if (!has('margins')) continue;
                        const win = j.window.max == null ? `≥ ${signed(j.window.min, 0)}` : `${signed(j.window.min, 0)}…${signed(j.window.max, 0)}`;
                        const each = placements.map(p => signed(p.margin)).join(' / ');
                        const trims = placements.map(p => signed(p.trimDb)).join(' / ');
                        const band = ctx === 'music' ? `presence rise ${fmt(j.band)} dB (≥ ${bandRule.overMusic.minRiseDb})` : `${fmt(j.band, 0)} bands ≥ +6 dB`;
                        const why = j.failures.join(', ');
                        verdict('margins', j.pass, `${lane} over ${bedName}: median ${signed(j.margin)} LU (${each}; cue trims ${trims} dB, ${j.n} admitted), want ${win}; ${band}, GR ${fmt(j.gr)} dB${why ? ` — ${why}` : ''}`);
                    }
                    if (has('margins') && bandLufs.length) info('margins', `${bedName}: the band each placement meets (music stem, 3 s before the onset, at the output) ${fmt(Math.min(...bandLufs))}…${fmt(Math.max(...bandLufs))} LUFS, median ${fmt(median(bandLufs))} (${bandLufs.length} placements)`);
                    if (errors.length) info('margins', `${bedName}: page errors: ${errors.slice(0, 3).join(' | ')}`);
                },
            });
        }
    }
    if (has('limiter')) {
        for (const noWorklets of [false, true]) {
            units.push({
                name: `limiter unit (${noWorklets ? 'fallback' : 'worklet'})`,
                async run() {
                    const u = await renderLimiterUnit(browser, baseUrl, { seed: SEED, noWorklets });
                    const m = limiterUnitRows(u);
                    const want = noWorklets ? 'fallback' : 'worklet';
                    // The worklet holds LIMITER_CEILING_DBFS (sample peak) and so
                    // −1 dBTP; the fallback is an emergency path held to 1.1's
                    // −0.9 dBFS sample peak only.
                    const ceilingOk = noWorklets
                        ? m.burstOutDbfs <= FALLBACK_MAX_DBFS
                        : m.burstOutDbfs <= LIMITER_CEILING_DBFS + 0.1 && m.burstOutDbtp <= LOUDNESS_TARGETS.ceiling.truePeakDbtp;
                    const wantPeak = noWorklets
                        ? `≤ ${FALLBACK_MAX_DBFS} dBFS`
                        : `≤ ${fmt(LIMITER_CEILING_DBFS + 0.1, 1)} dBFS and ≤ ${LOUDNESS_TARGETS.ceiling.truePeakDbtp} dBTP`;
                    verdict('limiter', m.limiterKind === want && ceilingOk && Math.abs(m.staticGainDb) <= 0.2,
                        `${m.limiterKind} (asked ${want}): burst ${signed(m.burstInDbfs)} dBFS in → ${fmt(m.burstOutDbfs, 2)} dBFS out (TP ${fmt(m.burstOutDbtp, 2)} dBTP), want ${wantPeak}; static gain ${signed(m.staticGainDb, 2)} dB at −20 dBFS, want 0 ± 0.2`);
                },
            });
        }
    }
    if (has('switch')) {
        units.push({
            name: 'preset switch',
            async run() {
                const r = await scene('presetSwitch');
                const rows = switchRows(r);
                if (rows.length < SWITCH_ROWS_WANTED) verdict('switch', false, `expected ${SWITCH_ROWS_WANTED} switches, saw ${rows.length}`);
                const L = SWITCH_LIMITS;
                for (const row of rows) {
                    const head = `${row.label} at ${fmt(row.t)} s: old ${fmt(row.oldLufs)} → new ${fmt(row.newLufs)} LUFS-M`;
                    if (row.direction == null) { verdict('switch', false, `${head}: not measurable (want exactly one side silent — Signals has no bed)`); continue; }
                    const bump = `bump ${fmt(row.bumpDb)} dB over the band's p90 (switch window M max ${fmt(row.maxDuring)})`;
                    if (row.direction === 'out') {
                        verdict('switch', row.pass, `${head} (Town band → Signals): ${bump}; ${fmt(row.fadedDb)} dB down ${fmt(SIGNALS_FADE_SEC)} s in (the fade's end), silent (< ${L.silenceDbfs} dBFS) ${row.silentAfter != null ? `${fmt(row.silentAfter, 2)} s in` : `not within ${fmt(4)} s`}, largest rise after the fade ${fmt(row.clickDb)} dB; want bump ≤ ${L.bumpDb} dB, ≥ ${L.fadedDb} dB down, silent, rise ≤ ${L.clickRiseDb} dB (no click)`);
                    } else {
                        verdict('switch', row.pass, `${head} (Signals → Town band): ${bump}; the band heard (> ${L.soundDbfs} dBFS) ${row.entryAfter != null ? `${fmt(row.entryAfter, 2)} s in` : 'never'}; want bump ≤ ${L.bumpDb} dB, heard by the fade's end (${fmt(SIGNALS_FADE_SEC)} s)`);
                    }
                }
            },
        });
    }
    if (has('ducks')) {
        units.push({
            name: 'ducked time',
            async run() {
                for (const name of ['townBand']) {
                    const r = await scene(name);
                    const d = duckRows(r);
                    const j = judgeDuckedTime(d.fractions);
                    const pct = Object.entries(d.fractions).map(([k, v]) => `${k} ${fmt(100 * v)} %`).join(', ');
                    verdict('ducks', j.pass && d.windows > 0, `${name} (${r.meta.seconds} s, ${d.windows} duck windows, ${d.cancelled} cancelled): ${pct}; want ≥ 1 window and ≤ ${fmt(100 * j.budget, 0)} % per bus`);
                }
            },
        });
    }
    if (has('avsync')) {
        units.push({
            name: 'AV sync',
            async run() {
                const r = await scene('avSync');
                const a = avSyncRows(r);
                verdict('avsync', a.n > 0 && a.missed === 0 && a.medianAbsMs <= AV_SYNC.medianAbsMs && a.p95AbsMs <= AV_SYNC.p95AbsMs,
                    `published vs heard: ${a.n} notes, ${a.missed} unheard, median |err| ${fmt(a.medianAbsMs)} ms, p95 ${fmt(a.p95AbsMs)} ms; want median ≤ ${AV_SYNC.medianAbsMs}, p95 ≤ ${AV_SYNC.p95AbsMs}`);
                const arrivals = retiredAccentRows(r, 'arrival');
                verdict('avsync', arrivals.length === 3 && arrivals.every(row => row.pass && row.offsetMs != null && Math.abs(row.offsetMs) <= CROWN_SYNC_MS),
                    `silent arrival accents: score offsets ${arrivals.map(row => signed(row.offsetMs, 1)).join(' / ')} ms; want each score on its accent (±${CROWN_SYNC_MS} ms), with a caption, zero synth starts and zero ducks`);
                info('avsync', `cue score: ${r.meta.cueScore.published} published, ${r.meta.cueScore.anchored} anchored, ${r.meta.cueScore.snapped} snapped, ${r.meta.cueScore.dropped} dropped`);
            },
        });
    }
    if (has('determinism')) {
        units.push({
            name: 'determinism',
            async run() {
                for (const name of ['townBand', 'signalsBusy']) {
                    const a = await scene(name);
                    const b = await render(`${name}#2`, sceneSpec(name));
                    const ma = sceneMetrics(a);
                    const mb = sceneMetrics(b);
                    let maxDiff = 0;
                    const n = Math.min(a.program.L.length, b.program.L.length);
                    for (let i = 0; i < n; i++) maxDiff = Math.max(maxDiff, Math.abs(a.program.L[i] - b.program.L[i]), Math.abs(a.program.R[i] - b.program.R[i]));
                    const d = Math.abs(ma.lufsI - mb.lufsI);
                    verdict('determinism', d <= DETERMINISM_LU, `${name}: LUFS-I ${fmt(ma.lufsI, 2)} vs ${fmt(mb.lufsI, 2)} (Δ ${fmt(d, 3)} LU), max sample Δ ${maxDiff.toExponential(2)}; want Δ ≤ ${DETERMINISM_LU} LU`);
                }
            },
        });
    }
    const options = { ...reporter, has, render, renderOnce, browser, baseUrl, scene, marginBed, bank, clusters, pieceFilter: PIECE_FILTER, shard: SHARD };
    units.push(...transportUnits(options));
    units.push(...signalUnits(options));
    units.push(...quietMixUnits(options));
    units.push(...musicUnits(options));
    units.push(...listeningUnits(options));
    return units;
}

// ---------------------------------------------------------------- pool ----
async function pool(units, jobs) {
    let next = 0;
    const workers = Array.from({ length: Math.min(jobs, units.length) }, async () => {
        while (next < units.length) {
            const unit = units[next++];
            const start = performance.now();
            log(`start ${unit.name}`);
            try {
                await unit.run();
            } catch (e) {
                verdict(unit.check || 'probe', false, `${unit.name}: ${e.stack || e.message || e}`);
            } finally {
                const seconds = (performance.now() - start) / 1000;
                timings.push({ name: unit.name, seconds });
                log(`done ${unit.name} in ${seconds.toFixed(2)} s`);
            }
        }
    });
    await Promise.all(workers);
}

function judgeBaseline() {
    const current = Object.fromEntries(Object.entries(summary).map(([k, v]) => [k, Object.fromEntries(Object.entries(v).map(([m, x]) => [m, Number.isFinite(x) ? Number(x.toFixed(2)) : null]))]));
    if (UPDATE) {
        const previous = fs.existsSync(BASELINE_FILE) ? JSON.parse(fs.readFileSync(BASELINE_FILE, 'utf8')) : null;
        const merged = { ...(previous?.summary || {}), ...current };
        const doc = {
            note: 'Reviewed baseline for scripts/audio/probe.mjs (virtual clock). Regenerate with `node scripts/audio/probe.mjs --update` after a reviewed audio change; the plan re-baselines at the end of Waves 1, 4 and 6.',
            generatedAt: new Date().toISOString().slice(0, 10),
            seed: SEED, programTrimDb: PROGRAM_TRIM_DB, standardVolumeStep: STANDARD_VOLUME_STEP,
            tolerance: BASELINE_TOLERANCE, summary: merged,
        };
        fs.mkdirSync(path.dirname(BASELINE_FILE), { recursive: true });
        fs.writeFileSync(BASELINE_FILE, `${JSON.stringify(doc, null, 2)}\n`);
        for (const row of compareBaseline(current, previous?.summary)) {
            info('baseline', `${row.key} ${row.metric}: ${fmt(row.baseline, 2)} → ${fmt(row.current, 2)} (${signed(row.delta, 2)})`);
        }
        info('baseline', `wrote ${path.relative(process.cwd(), BASELINE_FILE)} (${Object.keys(current).length} rows updated)`);
        return;
    }
    if (!fs.existsSync(BASELINE_FILE)) {
        verdict('baseline', false, `no ${path.relative(process.cwd(), BASELINE_FILE)}; run with --update and review it`);
        return;
    }
    const base = JSON.parse(fs.readFileSync(BASELINE_FILE, 'utf8'));
    if (base.programTrimDb !== PROGRAM_TRIM_DB) info('baseline', `baseline taken at PROGRAM_TRIM_DB ${base.programTrimDb}, tree has ${PROGRAM_TRIM_DB}`);
    const rows = compareBaseline(current, base.summary, base.tolerance || BASELINE_TOLERANCE);
    for (const row of rows) {
        if (!row.pass) verdict('baseline', false, `${row.key} ${row.metric}: ${fmt(row.current, 2)} vs baseline ${fmt(row.baseline, 2)} (${signed(row.delta, 2)}), want within ±${row.tolerance}`);
    }
    const drift = rows.length ? Math.max(...rows.map(r => Math.abs(r.delta))) : null;
    verdict('baseline', rows.length > 0 && rows.every(r => r.pass), `${rows.length} numbers vs ${path.relative(process.cwd(), BASELINE_FILE)} (${base.generatedAt}); largest drift ${fmt(drift, 2)} (drift only: the targets are judged above)`);
}

// ---------------------------------------------------------------- main ----
async function main() {
    if (args.soak) {
        await runSoak({ ...reporter, seconds: args['soak-seconds'] != null ? Number(args['soak-seconds']) : null, update: UPDATE });
        return finish();
    }
    let server = null;
    let harnessBrowser = null;
    let appBrowser = null;
    let app = null;
    const harness = async () => (harnessBrowser ||= await launchChromium({ headless: true, args: HARNESS_CHROME_ARGS }));
    const appB = async () => (appBrowser ||= await launchChromium({ headless: true, args: APP_CHROME_ARGS }));
    try {
        server = await startStaticServer();
        const units = [];
        const bank = {};
        const clusters = {};
        if (has('songbook')) {
            const { pieces, failures } = analyzeSongbook();
            verdict('songbook', pieces.length > 0 && !failures.length, `${pieces.length} pieces, ${failures.length} failures ${failures.join(', ')}`);
        }
        if (has('evensong')) {
            const events = ['commit', 'push', 'release'].map((kind, repoSlot) => ({ kind, repoSlot, minuteOfDay: 600 + 90 * repoSlot }));
            for (const mode of ['major', 'minor']) {
                const { ok, errors } = validateEvensongGrammar(composeEvensong(events, { tonic: 'A', mode }));
                verdict('evensong', ok, `${mode} grammar ${errors.join(', ')}`);
            }
        }
        if (VIRTUAL_CHECKS.some(has) || has('townbandhours')) {
            const browser = VIRTUAL_CHECKS.some(has) ? await harness() : null;
            const consumers = [has('scenes') || has('baseline'), ...['ducks', 'determinism', 'air', 'bank', 'isleband', 'score'].map(has)];
            const render = makeRenderer(browser, server.baseUrl, {
                seed: SEED, noWorklets: NO_WORKLETS, consumers: { townBand: consumers.filter(Boolean).length },
            });
            for (const u of virtualUnits(render, browser, server.baseUrl, bank, clusters)) units.push({ ...u, check: u.name.split(' ')[0] });
            log(`virtual clock: seed ${SEED}, PROGRAM_TRIM_DB ${PROGRAM_TRIM_DB}, standard step ${STANDARD_VOLUME_STEP}${NO_WORKLETS ? ', worklets disabled (native fallbacks)' : ''}`);
        }
        await pool(units, JOBS);
        if (has('honesty')) {
            const groups = Object.values(clusters);
            const locked = groups.flatMap(c => c.phaseLocked);
            verdict('honesty', groups.length === 2 && locked.length === 0, `must-never 13 (SIG-10): phase-locked urgent bells among six same-tick needs-you and six errors: ${groups.length < 2 ? 'not measured' : locked.length ? locked.map(p => `${p.kind} ${p.a}/${p.b} ×${p.hits}`).join(', ') : 'none'}; want none`);
        }
        if (has('baseline')) judgeBaseline();
        if (has('bank')) judgeBankRows(bank, verdict);
        const appUnits = [];
        // Each sim runs in a fresh browser context. Only the read-only server is shared.
        if (APP_CHECKS.some(name => name !== 'lint' && has(name))) app = await startIsolatedServer();
        if (['routing', 'away'].some(has)) {
            appUnits.push({ name: 'app busy day (routing, away)', check: 'app', run: async () => judgeBusy(await appBusyUnit(await appB(), app, reporter), reporter) });
        }
        if (has('ceremony')) {
            appUnits.push({ name: 'app team-gather (ceremony)', check: 'ceremony', run: async () => judgeCeremony(await appCeremonyUnit(await appB(), app, reporter), reporter) });
        }
        if (has('continuity')) {
            appUnits.push({ name: 'app blur → focus (continuity)', check: 'continuity', run: async () => judgeContinuity(await appContinuityUnit(await appB(), app, reporter), reporter) });
        }
        if (has('fps')) {
            appUnits.push({ name: 'app frame cost, sound on vs off (fps)', check: 'fps', run: async () => judgeFrameCost(await appFrameCostUnit(await appB(), app, reporter), reporter) });
        }
        if (has('awakening')) {
            appUnits.push({ name: 'app first enable (awakening, 7.4)', check: 'awakening', run: async () => judgeAwakening(await appAwakeningUnit(await appB(), app, reporter), reporter, WAVE7_LIMITS) });
        }
        if (has('captionprobe')) {
            appUnits.push({ name: 'app captions with sound off (captionprobe)', check: 'captionprobe', run: async () => judgeCaption(await appCaptionUnit(await appB(), app, reporter), reporter) });
        }
        if (has('lint')) {
            for (const u of await lintUnits(await harness(), server, reporter)) appUnits.push({ ...u, check: 'lint' });
        }
        // The realtime units run after the renders so render CPU never
        // competes with a live audio thread.
        await pool(appUnits, 1);
    } finally {
        await harnessBrowser?.close().catch(() => {});
        await appBrowser?.close().catch(() => {});
        await app?.stop();
        await server?.close();
    }
    return finish();
}

function finish() {
    const passed = results.filter(r => r.pass === true);
    // Short soaks and explicit baseline-only updates are reporting runs.
    const reportOnly = (args.soak && args['soak-seconds'] != null) || (UPDATE && ONLY.length === 1 && has('baseline'));
    if (passed.length === 0 && !reportOnly) verdict('probe', false, 'no checks passed');
    const failed = results.filter(r => r.pass === false);
    const warned = results.filter(r => r.warn);
    if (OUT) {
        fs.mkdirSync(OUT, { recursive: true });
        fs.writeFileSync(path.join(OUT, 'probe-report.json'), JSON.stringify({ seed: SEED, jobs: JOBS, only: ONLY, soak: Boolean(args.soak), seconds: (Date.now() - t0) / 1000, programTrimDb: PROGRAM_TRIM_DB, targets: LOUDNESS_TARGETS, summary, timings, results }, null, 2));
    }
    console.log(`\naudio:probe ${failed.length ? 'FAILED' : 'passed'}: ${passed.length} pass, ${failed.length} fail, ${warned.length} warned in ${((Date.now() - t0) / 1000).toFixed(0)} s (seed ${SEED}, --jobs ${JOBS}${args.soak ? ', --soak' : ''})`);
    for (const f of failed) console.log(`  FAIL ${f.check}: ${f.detail}`);
    for (const w of warned) console.log(`  WARN ${w.check}: ${w.detail}`);
    process.exitCode = failed.length ? 1 : 0;
}

main().catch((e) => { console.error(e); process.exitCode = 1; });
