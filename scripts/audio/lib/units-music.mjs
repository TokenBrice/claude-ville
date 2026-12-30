import { fmt, signed } from './format.mjs';
import {
    judgeLane, median, MUSIC_LIMITS, arrangementSwitch, bandStep, breathsPerWindow,
    earlyReturns, judgeIsleArm, judgeStemBalance, laneWindow, loopsPerPieceHour, nightDarker,
    spearman,
} from './checks.mjs';
import {
    PERCUSSION_SEGMENTS, RAIN_SWITCH_AT, TOWN_SESSION, WAIT_CADENCE, musicStemScene, percussionScene,
    rainSwitchScene, townSessionScene, waitCadenceScene,
} from './scenes.mjs';
import { bandLevelDb } from './probe-virtual.mjs';
import {
    bandRows, armRow, dutyOf, nodesPerNoteRow, noteRows, percussionPerBar,
    seatLufs, seatPairs, stopLevels, visitRows,
} from './probe-music.mjs';
import { townBandHours } from './music-sim.mjs';
import {
    identicalRenditionGap, motifStatements, parallelPerfects, phraseReheard, range, renditions,
    seatLine, tonalReheard,
} from '../score-analyzer.mjs';
import { loudness } from './analyze.mjs';
import { marginAt } from './timeline.mjs';
import { sessionMetrics } from '../metrics/session-metrics.mjs';
import { PIECES, PLAYLISTS } from '../../../claudeville/src/presentation/shared/audio/bgm/BgmSongbook.js';
import { voicingFor } from '../../../claudeville/src/presentation/shared/audio/music/Voicings.js';
import { AUDIBILITY_WINDOWS, LOUDNESS_TARGETS, MEMORY_BUDGET } from '../../../claudeville/src/presentation/shared/audio/Loudness.js';

const pct = x => (Number.isFinite(x) ? `${Math.round(100 * x)} %` : '—');

// The music. The stem matrix (every piece of PIECES × day/night, Isle Band,
// one full-band render each in the piece's own arrangement, every seat on
// its own stem) feeds musicstems (6.2), isleband (6.1) and nightmusic (6.3);
// each render is reduced to numbers in its unit. The score (6.5) also runs
// the shipped Sequencer headless (lib/music-sim.mjs).
// The headless score run (6.5): the whole seeded working day compiles in
// well under a second, so the 8 hours always run.
const SCORE_HOURS = 8;
const re = (v, lead) => (Number.isFinite(v) && Number.isFinite(lead) ? v - lead : (v === -Infinity ? -Infinity : null));
const lu = v => (v === -Infinity ? '−∞' : signed(v));
const MUSIC_MARGIN = { bedWindowSec: AUDIBILITY_WINDOWS.bedWindowSec, cueWindowSec: 2.5, silenceFloorLufs: -80 };
const ROUTINE_KINDS = new Set(['arrival', 'departure', 'recovered', 'recovery', 'council', 'turnDone']);
const midiName = m => (Number.isFinite(m) ? `${['C', 'C♯', 'D', 'D♯', 'E', 'F', 'F♯', 'G', 'G♯', 'A', 'A♯', 'B'][((m % 12) + 12) % 12]}${Math.floor(m / 12) - 1}` : '—');

// One 16-bar rendition of a piece: pickup + min(16, its bars) bars + 1.5 s.
function stemSeconds(piece) {
    const bpb = piece.beatsPerBar || 4;
    const beat = 60 / piece.bpm;
    const pickup = (piece.pickup || []).reduce((s, [, b]) => s + b, 0);
    return Math.ceil(0.6 + (pickup + Math.min(16, piece.chords.length) * bpb) * beat + 1.5);
}

// A stem-matrix render → numbers: per-seat LUFS-I, the bands (each the
// admitted seats of Voicings at the arrangement the band actually played,
// the piece's own players), the players the voicing seats and those heard
// per seat, the Isle arm, nodes per note, the stop lint, the lead's
// range and the melody–bass parallels.
// The seats a piece's arrangement names (C4: lead, counter, engine,
// descant); bass and percussion are the band's own.
const PLAYER_SEATS = Object.freeze(['lead', 'counter', 'engine', 'descant']);
function stemRow(r, { piece, phase, voice, has }) {
    const marks = r.meta.music?.marks || [];
    const first = marks.find(m => m.kind === 'loop' && m.piece === piece);
    const barSec = first?.barSec ?? null;
    const from = first?.t ?? r.meta.warmup;
    const to = Math.min(r.meta.warmup + r.meta.seconds, barSec ? from + 16 * barSec : Infinity);
    const win = { from, to };
    const pairs = seatPairs(r, win);
    const seats = has('musicstems') ? seatLufs(pairs, r.sr) : {};
    const arr = first?.arrangement ?? {};
    const voicing = band => voicingFor({ voice, piece, keyframe: arr.keyframe, weather: arr.weather, season: arr.season, band });
    const admitted = [0, 1, 2, 3].map(band => voicing(band).admitted.filter(s => pairs[s]));
    const bands = has('musicstems') ? bandRows(r, pairs, admitted, win) : [];
    const notes = noteRows(r, win);
    // The piece's own passes (and their pickups): stingers, tags and
    // interludes seat other players by design.
    const own = notes.filter(n => n.segment === 'pass' || n.segment === 'pickup');
    const players = Object.fromEntries(PLAYER_SEATS.map(seat => [seat, {
        want: voicing(3).seats[seat]?.instrument ?? null,
        heard: [...new Set(own.filter(n => n.seat === seat).map(n => n.instrument).filter(Boolean))],
    }]));
    const lead = seatLine(notes, 'lead');
    const voicesPlayed = [...new Set(marks.filter(m => m.kind === 'loop' || m.kind === 'chunk').map(m => m.voice))];
    return {
        piece, phase, voice, keyframe: arr.keyframe ?? null, voicesPlayed, window: win, found: Boolean(first),
        presence: has('isleband')
            ? Object.fromEntries(Object.entries(pairs).map(([seat, p]) => [seat, bandLevelDb(p, r.sr, 2000, 5000)]))
            : null,
        seats, admitted, players, bands, steps: bands.slice(1).map((band, k) => bandStep(bands[k], band)),
        arm: has('isleband') ? armRow(r, win) : null,
        nodes: nodesPerNoteRow(r), stops: stopLevels(r, { maxDb: MUSIC_LIMITS.stopMaxDb }),
        lead: range(lead), parallels: parallelPerfects(lead, seatLine(notes, 'bass')),
        errors: r.errors,
    };
}

export function musicUnits({ renderOnce, scene, marginBed, has, verdict, info, seed: SEED, pieceFilter = null, shard = null }) {
    const units = [];
    const L = MUSIC_LIMITS;
    const stemChecks = ['musicstems', 'isleband', 'nightmusic', 'score'];
    if (stemChecks.some(has)) {
        let pieces = pieceFilter?.length ? PIECES.filter(p => pieceFilter.includes(p.name)) : PIECES;
        if (shard) pieces = pieces.filter((_, i) => i % shard.total === shard.index);
        for (const piece of pieces) {
            units.push({
                name: `musicstems (6.1–6.3, 6.5: ${piece.name}, day and night, Isle)`,
                async run() {
                    const rows = {};
                    for (const phase of ['day', 'night']) {
                        const spec = musicStemScene({ piece: piece.name, seconds: stemSeconds(piece), phase });
                        if (!has('isleband')) spec.stems = [];
                        if (!has('musicstems') && !has('isleband')) spec.musicProbe.seatStems = [];
                        const r = await renderOnce(`music:stems:${piece.name}:${phase}:isle`, spec, { program: false });
                        rows[`${phase}:isle`] = stemRow(r, { piece: piece.name, phase, voice: 'isle', has });
                    }
                    for (const row of Object.values(rows)) {
                        const tag = `${piece.name} ${row.phase} ${row.voice} (${row.keyframe ?? '—'})`;
                        if (!row.found) { verdict('musicstems', false, `${tag}: no loop of the pinned piece in the render (errors: ${row.errors.slice(0, 2).join(' | ') || 'none'})`); continue; }
                        const lead = row.seats.lead;
                        const reLead = Object.entries(row.seats).filter(([s]) => s !== 'lead').map(([s, v]) => `${s} ${lu(re(v, lead))}`).join(', ');
                        // Gated on the combinations the Town band plays (PLAYLISTS:
                        // day pieces by day, night pieces at night); a piece in the
                        // other phase's voicing prints as INFO.
                        const played = PLAYLISTS[row.phase]?.includes(piece.name);
                        const judge = (check, pass, detail) => (played ? verdict(check, pass, detail) : info(check, `(not played at ${row.phase}) ${pass ? 'would pass' : 'would fail'}: ${detail}`));
                        if (has('musicstems')) {
                            info('musicstems', `${tag}: per-seat LU re lead (lead ${fmt(lead)} LUFS-I): ${reLead}; admitted by band ${row.admitted.map(a => a.join('+')).join(' / ')}; voice played ${row.voicesPlayed.join('/') || '—'}`);
                            const b = judgeStemBalance(row.seats, row.admitted[3]);
                            judge('musicstems', b.pass && row.voicesPlayed.length === 1 && row.voicesPlayed[0] === row.voice, `${tag}: MUSL-2 stems re lead ${b.rows.map(x => `${x.seat} ${lu(x.reLead)}${x.window ? ` [${signed(x.window[0], 1)} ± ${x.window[1]}]` : ''}${x.pass ? '' : ' ✗'}`).join(', ')}; want every admitted seat in its window, ≥ ${L.floorLu} LU and under the lead`);
                            const steps = row.steps.map((s, i) => `${i}→${i + 1} onsets ${signed(100 * s.rise, 0)} % / octave max ${lu(s.maxOctaveDb)} dB${s.pass ? '' : ' ✗'}`);
                            const seated = PLAYER_SEATS.filter(seat => row.admitted[3].includes(seat));
                            const wrong = seated.filter(seat => row.players[seat].heard.length !== 1 || row.players[seat].heard[0] !== row.players[seat].want);
                            judge('musicstems', seated.length > 0 && wrong.length === 0, `${tag}: the arrangement's players per seat (want → heard) ${seated.map(seat => `${seat} ${row.players[seat].want} → ${row.players[seat].heard.join('/') || '—'}${wrong.includes(seat) ? ' ✗' : ''}`).join(', ')}; want each seat played by its own player alone (C4)`);
                            judge('musicstems', row.steps.every(s => s.pass), `${tag}: MUSL-3 bands (${row.bands.map(x => x.onsets).join('/')} onsets) ${steps.join('; ')}; want ≥ +${100 * L.bandOnsetRise} % onsets or ≥ ${L.bandOctaveDb} dB in some octave band at every step`);
                        }
                        if (has('isleband')) {
                            const n = row.nodes;
                            verdict('isleband', n.notes > 0 && n.over === 0, `${tag}: nodes per note max ${n.max} over ${n.notes} notes (${Object.entries(n.byInstrument).map(([k, v]) => `${k} ${v}`).join(', ')}; first notes reported separately: ${n.firsts}); want ≤ ${L.nodesPerNote}`);
                        }
                        if (has('nightmusic') && row.phase === 'night') {
                            judge('nightmusic', row.lead.high != null && row.lead.high <= L.nightLeadMaxMidi, `${tag}: the night lead sounds ${midiName(row.lead.low)}–${midiName(row.lead.high)}; want ≤ A5`);
                            verdict('nightmusic', row.stops.voices > 0 && row.stops.over === 0, `${tag}: ${row.stops.voices} stopped voices, the loudest at its stop ${fmt(row.stops.worstDb)} dB re its peak (${row.stops.over} above ${L.stopMaxDb} dB); want none above`);
                        }
                        if (has('score')) {
                            verdict('score', row.parallels.length === 0, `${tag}: melody–bass parallel fifths/octaves ${row.parallels.length}${row.parallels.length ? ` (${row.parallels.slice(0, 3).map(p => `${p.interval} at ${fmt(p.at, 2)} s`).join(', ')})` : ''}; want 0 (MUS-18)`);
                        }
                    }
                    if (has('isleband')) {
                        for (const phase of ['day', 'night']) {
                            const isle = rows[`${phase}:isle`].arm;
                            const j = judgeIsleArm(isle);
                            verdict('isleband', j.pass, `${piece.name} ${phase} (music + its air${isle.air ? '' : ' — no air tap'}; dry S/M ${fmt(isle.dry.sideMidDb)} dB): Isle laptop loss ${fmt(isle.laptopLossLu)} LU, S/M ${fmt(isle.sideMidDb)} dB, mono fold ${fmt(isle.monoLossLu)} LU, 2–5 kHz ${fmt(isle.presenceDb)} dB; want Isle laptop ≤ ${L.laptopLossMaxLu} LU, S/M ${L.sideMidDb[0]}…${L.sideMidDb[1]} dB, mono ≤ ${L.monoLossMaxLu} LU${j.failures.length ? ` — ${j.failures.join(', ')}` : ''}`);
                        }
                        const nd = nightDarker(rows['day:isle'].arm.presenceDb, rows['night:isle'].arm.presenceDb);
                        const per = k => Object.entries(rows[k].presence).map(([seat, v]) => `${seat} ${fmt(v)}`).join(', ');
                        info('isleband', `${piece.name}: 2–5 kHz band level per seat (dB, output-referred), Isle day ${per('day:isle')}; night ${per('night:isle')}; air-wet share in the arm: day ${fmt(rows['day:isle'].arm.presenceDb - rows['day:isle'].arm.dry.presenceDb)} dB, night ${fmt(rows['night:isle'].arm.presenceDb - rows['night:isle'].arm.dry.presenceDb)} dB (arm − dry)`);
                        verdict('isleband', nd.pass, `${piece.name}: Isle 2–5 kHz share night ${fmt(rows['night:isle'].arm.presenceDb)} vs day ${fmt(rows['day:isle'].arm.presenceDb)} dB (${fmt(nd.under)} dB under); want ≥ ${L.nightPresenceUnderDayDb} dB under`);
                    }
                },
            });
        }
    }
    if (has('isleband')) {
        units.push({
            name: 'isleband (6.1: the music bakes within S8)',
            async run() {
                const r = await scene('townBand');
                const stats = r.meta.diagnostics?.bank;
                const music = stats?.byClient?.music ?? null;
                const bytes = typeof music === 'number' ? music : (music?.bytes ?? music?.resident ?? null);
                verdict('isleband', stats != null && Number.isFinite(bytes) && bytes <= MEMORY_BUDGET.music, `Town band busy: the music client resident ${fmt(bytes / 1048576, 2)} MiB of ${fmt(MEMORY_BUDGET.music / 1048576, 1)} MiB ; bank total ${fmt((stats?.residentBytes ?? NaN) / 1048576, 2)} MiB; slices judged in \`bank\``);
            },
        });
    }
    if (has('score')) {
        units.push({
            name: 'score (6.5: routine cues silenced over the Town band)',
            async run() {
                for (const name of ['townBand']) {
                    const r = await scene(name);
                    const soundingRoutine = r.meta.scheduled.filter(s => !s.silent && ROUTINE_KINDS.has(s.kind));
                    verdict('score', soundingRoutine.length === 0, `${name}: sounding routine cues over the Town band: ${soundingRoutine.length}; want 0 (v0.69 calm signal diet)`);
                }
            },
        });
    }
    if (has('score') || has('townbandhours')) {
        const headlessOnly = !has('score');
        units.push({
            name: `score (6.5: ${SCORE_HOURS}-hour seeded Town band, headless)`,
            async run() {
                const t0 = Date.now();
                const sim = townBandHours({ hours: SCORE_HOURS, seed: SEED });
                const own = sim.marks.filter(m => m.kind === 'rendition');
                const ownGap = identicalRenditionGap(own.map(m => ({ piece: m.piece, t: m.t, key: m.key })));
                const notes = noteRows(sim.marks).filter(n => n.seat !== 'percussion');
                const beatSec = Object.fromEntries(sim.marks.filter(m => m.kind === 'loop').map(m => [m.piece, m.beatSec]));
                const derived = identicalRenditionGap(renditions(notes, { beatSec }));
                const pass = own.length > 0 && ownGap.minGapSec >= L.renditionGapSec && derived.minGapSec >= L.renditionGapSec;
                verdict(headlessOnly ? 'townbandhours' : 'score', pass, `${SCORE_HOURS} h of the Town band (seed ${SEED}, ${fmt((Date.now() - t0) / 1000, 1)} s): ${own.length} 16-bar renditions; nearest identical pair ${fmt(ownGap.minGapSec / 60, 1)} min by the sequencer's keys, ${fmt(derived.minGapSec / 60, 1)} min by the analyzer's (notes on the sixteenth grid; ${derived.pairs.length} identical pairs in all); want ≥ 60 min`);
                const loops = loopsPerPieceHour(own.map(m => ({ piece: m.piece, t: m.t, key: m.key })));
                const vis = visitRows(sim.marks, sim.seconds);
                const returns = earlyReturns(vis.pieces, { setSize: PLAYLISTS.day.length });
                verdict(headlessOnly ? 'townbandhours' : 'townband', loops.pass && returns.pass, `${SCORE_HOURS} h headless: loops (identical renditions) per piece per hour worst ${loops.worst.loops} (${loops.worst.piece ?? '—'}); early returns ${returns.returns.length} (nearest ${fmt(returns.minGapSec / 60, 1)} min); want ≤ ${L.loopsPerPieceHour} and none < ${returns.minSec / 60} min`);
                const hour = notes.filter(n => n.t < 3600);
                const on = coveredSpans(vis.visits, 0, 3600);
                const tonal = tonalReheard(hour, on);
                const phrase = phraseReheard(hour, on);
                info(headlessOnly ? 'townbandhours' : 'score', `Town band hour 1 (headless, from notes): tonal re-heard ${fmt(tonal.pct)} % of ${tonal.windows} windows, phrase ${fmt(phrase.pct)} % of ${phrase.grams} grams; motif statements ${motifStatements(hour).count} in the hour (Willowbrook's own opening included)`);
            },
        });
    }
    if (has('townband')) {
        units.push({
            name: `townband (6.7: a ${TOWN_SESSION.seconds / 60}-min Town band session)`,
            async run() {
                const r = await renderOnce('music:town:session', townSessionScene());
                const end = r.meta.warmup + r.meta.seconds;
                const vis = visitRows(r.meta.music?.marks || [], end);
                const from = r.meta.warmup;
                const returns = earlyReturns(vis.pieces, { setSize: PLAYLISTS.day.length });
                verdict('townband', vis.pieces.length > 0 && returns.pass, `must-never 10 (Town band): ${vis.pieces.length} visits (${vis.pieces.map(v => v.piece).join(', ')}); early returns ${returns.returns.length}${returns.returns.length ? ` (${returns.returns.map(x => `${x.piece} after ${fmt(x.gapSec / 60, 1)} min`).join(', ')})` : ''}, nearest ${fmt(returns.minGapSec / 60, 1)} min; want none < ${returns.minSec / 60} min`);
                const pauses = [...vis.breaths.map(b => b.t), ...vis.interludes];
                const bw = breathsPerWindow(pauses, from, end);
                const breathLen = vis.breaths.map(b => b.until - b.t);
                const badBreath = breathLen.filter(s => Math.abs(s - L.breathSec) > L.breathTolSec);
                verdict('townband', bw.pass && badBreath.length === 0, `${vis.breaths.length} breaths (${fmt(Math.min(...breathLen), 3)}–${fmt(Math.max(...breathLen), 3)} s) and ${vis.interludes.length} interludes; 10-min windows without either: ${bw.empty.length} of ${bw.windows}; want ≥ 1 per 10 min, each breath ${L.breathSec} ± ${L.breathTolSec} s`);
                const duty = dutyOf(vis.visits.filter(v => v.what === 'piece' || v.what === 'interlude'), from, end);
                const interludeShare = dutyOf(vis.visits.filter(v => v.what === 'interlude'), from, end);
                verdict('townband', duty >= L.townDutyMin && interludeShare <= 0.15, `music duty ${pct(duty)} (interludes ${pct(interludeShare)} of the hour); want ≥ ${pct(L.townDutyMin)}, interludes ≤ 15 %`);
                // Tonal re-heard on 10-min windows (the basis of the SCN
                // 34.5 % baseline: each window measured on its own history);
                // the whole hour's figure is INFO.
                const tenMin = [];
                for (let a = from; a + 600 <= end + 1e-6; a += 600) {
                    const i = Math.round(a * r.sr);
                    const j = Math.round((a + 600) * r.sr);
                    tenMin.push(sessionMetrics(r.program.L.subarray(i, j), r.program.R.subarray(i, j), r.sr).repetition.dejaHeardPct);
                }
                const sm = sessionMetrics(r.program.L.subarray(Math.round(from * r.sr)), r.program.R.subarray(Math.round(from * r.sr)), r.sr);
                verdict('townband', tenMin.length > 0 && Math.max(...tenMin) <= L.townReheardMaxPct, `tonal re-heard in each of the six consecutive 10-min windows (each on its own history) ${tenMin.map(v => fmt(v, 0)).join('/')} %; want ≤ ${L.townReheardMaxPct} % in each (34.5 % in 10 min before)`);
                info('townband', `the whole hour's history: tonal re-heard ${fmt(sm.repetition.dejaHeardPct)} % of ${sm.repetition.tonalWindows} tonal windows (${fmt(sm.repetition.tonalPct)} % of windows tonal), phrase n-grams ${fmt(sm.repetition.ngram.reheardPct)} %`);
                const loops = loopsPerPieceHour(vis.renditions, { from });
                verdict('townband', loops.pass, `loops (identical 16-bar renditions) per piece in the hour: worst ${loops.worst.loops}${loops.worst.piece ? ` (${loops.worst.piece})` : ''} of ${vis.renditions.length} renditions; want ≤ ${L.loopsPerPieceHour}`);
                const lou = loudness(r.program.L.subarray(Math.round(from * r.sr)), r.program.R.subarray(Math.round(from * r.sr)), r.sr);
                const t = LOUDNESS_TARGETS.townBand;
                verdict('townband', Math.abs(lou.integrated - t.lufsI) <= t.toleranceLu, `session LUFS-I ${fmt(lou.integrated)} (${r.sr / 1000} kHz render; the 48 kHz 3-min scene is judged in \`scenes\`); want ${t.lufsI} ± ${t.toleranceLu}`);
                const full = loudness(r.program.L, r.program.R, r.sr);
                const call = r.meta.scheduled.find(s => s.kind === 'summons' && !s.silent && s.t >= r.meta.warmup + TOWN_SESSION.waitAt - 0.1);
                const win = laneWindow('needsYou', 'music');
                const margin = call ? marginAt(full.momentaryCurve, call.notes[0], MUSIC_MARGIN).margin : null;
                info('townband', `needs-you at ${TOWN_SESSION.waitAt / 60} min over the band: ${signed(margin)} LU in the ${r.sr / 1000} kHz session (the bell's partials above ${r.sr / 2000} kHz are cut here; judged at 48 kHz below)`);
                const { rows } = await marginBed('music', ['needsYou']);
                const j = judgeLane('needsYou', 'music', rows);
                verdict('townband', j.pass, `needs-you over the Town band (the \`margins\` needs-you render over music, 48 kHz): median ${signed(j.margin)} LU, want ${signed(win.min, 0)}…${signed(win.max, 0)} (S2 over music)${j.failures.length ? ` — ${j.failures.join(', ')}` : ''}`);
            },
        });
        units.push({
            name: 'townband (6.7 MUS-9: the waiting cadence)',
            async run() {
                const r = await renderOnce('music:town:wait', waitCadenceScene(), { program: false });
                const w = WAIT_CADENCE;
                const at = x => r.meta.warmup + x;
                // The band decides a phrase end's cadence when it compiles the
                // phrase end's 4-bar chunk (CHUNK_BARS, 1.5 s ahead of the
                // chunk), so a wait changes the phrase ends compiled after the
                // director's setWaiting reached it — up to a chunk and the
                // horizon later than the wait. The marks are in the order the
                // band made them: a cadence is judged by the call before it.
                const marks = (r.meta.music?.marks || []).filter(m => m.preset === 'townBand');
                const waitCall = marks.findIndex(m => m.kind === 'call:setWaiting' && m.arg === true);
                const answerCall = waitCall < 0 ? -1 : marks.findIndex((m, i) => i > waitCall && m.kind === 'call:setWaiting' && m.arg === false);
                const cadences = marks.map((m, i) => ({ ...m, i })).filter(m => m.kind === 'cadence');
                const before = cadences.filter(c => c.i < waitCall && c.t >= at(w.waitAt));
                const during = cadences.filter(c => c.i > waitCall && (answerCall < 0 || c.i < answerCall));
                const after = answerCall < 0 ? null : cadences.find(c => c.i > answerCall);
                // The director tells the band on its next 1 s tick (a render step of slack).
                const told = i => (i >= 0 ? marks[i].t - r.meta.warmup : null);
                const prompt = (i, sec) => told(i) != null && told(i) - sec <= 1.05;
                const pass = prompt(waitCall, w.waitAt) && prompt(answerCall, w.answerAt) && during.length > 0 && during.every(c => c.deceptive) && after?.type === 'home';
                const line = c => `${c.type} (${c.piece} bar ${c.bar} at ${fmt(c.t - r.meta.warmup, 1)} s)`;
                verdict('townband', pass, `a needs-you open ${w.waitAt}–${w.answerAt} s (the band told at ${fmt(told(waitCall), 2)} s, the answer at ${fmt(told(answerCall), 2)} s): phrase ends compiled while waiting ${during.map(line).join(', ') || 'none'}${before.length ? ` (already compiled when the wait came: ${before.map(line).join(', ')})` : ''}; the first compiled after the answer ${after ? line(after) : 'none'}; want the band told within the director's 1 s tick, every phrase end compiled while waiting deceptive, home after`);
            },
        });
    }
    if (has('percussion')) {
        units.push({
            name: 'percussion (6.9: a 10-minute Town band busy sim)',
            async run() {
                const r = await renderOnce('music:town:percussion', percussionScene(), { program: false });
                const marks = r.meta.music?.marks || [];
                const from = r.meta.warmup;
                const end = from + r.meta.seconds;
                // Judged on the bars that can drum (piece passes); each bar's
                // kit level in units of the piece's own rows (probe-music).
                const all = percussionPerBar(marks, { from, to: end, rowsOf: name => PIECES.find(p => p.name === name)?.percussion ?? null });
                const bars = all.filter(b => b.capacity > 0);
                const rho = spearman(bars.map(b => b.level), bars.map(b => b.density));
                const mean = (x, f) => x.reduce((a, b) => a + f(b), 0) / Math.max(1, x.length);
                const bySeg = PERCUSSION_SEGMENTS.map(s => { const x = bars.filter(b => b.from >= from + s.from && b.from < from + s.to); return `${s.from / 60}–${s.to / 60} min level ${fmt(mean(x, b => b.level), 2)} (${fmt(mean(x, b => b.onsets), 1)} hits/bar; ${[...new Set(x.map(b => b.piece))].join(', ') || '—'}) at density ${fmt(mean(x, b => b.density), 2)}`; });
                verdict('percussion', rho != null && rho >= L.spearmanMin, `workshop kit per bar, in units of each building's row in the piece, vs the total workshop density the band read, over ${bars.length} piece bars (${all.length - bars.length} tag/interlude bars play no kit): Spearman ${fmt(rho, 2)} (${bySeg.join('; ')}); want ≥ ${L.spearmanMin}`);
                // working === 0 from the last segment: the director's first
                // zero-density call, plus the horizon a chunk was compiled in.
                const lastSeg = PERCUSSION_SEGMENTS[PERCUSSION_SEGMENTS.length - 1];
                const zeroCall = marks.find(m => m.kind === 'call:setWorkshopDensity' && m.t >= from + lastSeg.from - 1 && Object.keys(m.arg || {}).length === 0);
                const zeroFrom = (zeroCall?.t ?? from + lastSeg.from) + 1.5;
                const late = marks.filter(m => m.kind === 'perc' && m.t >= zeroFrom);
                verdict('percussion', zeroCall != null && late.length === 0, `working === 0 from ${fmt(lastSeg.from, 0)} s: the director's densities empty at ${fmt(zeroCall?.t - from, 1)} s; percussion hits after it (+1.5 s horizon) ${late.length}; want 0`);
                const busySeg = PERCUSSION_SEGMENTS[2];
                const pairs = seatPairs(r, { from: from + busySeg.from, to: from + busySeg.to });
                const seats = seatLufs(pairs, r.sr);
                const reLead = re(seats.percussion, seats.lead);
                const [target, tol] = L.stems.percussion;
                verdict('percussion', reLead != null && Math.abs(reLead - target) <= tol, `busy segment: percussion stem ${lu(reLead)} LU re lead (lead ${fmt(seats.lead)}, percussion ${fmt(seats.percussion)} LUFS-I); want ${target} ± ${tol}`);
            },
        });
        units.push({
            name: 'percussion (6.9 MUS-16: rain re-dresses the band at a chunk boundary)',
            async run() {
                const r = await renderOnce('music:town:rain', rainSwitchScene(), { program: false });
                const marks = (r.meta.music?.marks || []).filter(m => m.preset === 'townBand');
                const changeAt = r.meta.warmup + RAIN_SWITCH_AT;
                const switches = marks.filter(m => m.kind === 'arrangement' && m.weather === 'rain').map(m => m.t);
                const boundaries = marks.filter(m => ['loop', 'chunk', 'interlude'].includes(m.kind)).map(m => m.t);
                const j = arrangementSwitch(switches, boundaries, changeAt);
                const call = marks.find(m => m.kind === 'call:setArrangement' && m.arg?.weather === 'rain');
                const played = marks.filter(m => m.kind === 'loop' || m.kind === 'chunk').filter(m => m.t >= (j.switchAt ?? Infinity)).map(m => m.arrangement?.weather);
                verdict('percussion', j.pass && played.length > 0 && played.every(w => w === 'rain'), `rain at ${fmt(RAIN_SWITCH_AT, 0)} s (the director asked at ${fmt(call ? call.t - r.meta.warmup : NaN, 2)} s): the arrangement switched at ${fmt(j.switchAt != null ? j.switchAt - r.meta.warmup : NaN, 2)} s, ${j.onBoundary ? 'on' : 'off'} a chunk boundary (the first after the change ${fmt(j.firstBoundary != null ? j.firstBoundary - r.meta.warmup : NaN, 2)} s); chunks after it ${played.join('/') || '—'}; want the first uncommitted boundary, rain from there`);
            },
        });
    }
    return units;
}

const coveredSpans = (visits, a, b) => visits.map(v => ({ from: Math.max(a, v.from), to: Math.min(b, v.to) })).filter(v => v.to > v.from);
