import { fmt, signed } from './format.mjs';
import {
    CROWN_SYNC_MS, CUE_STRATUM, LADDER, expectedLadder, judgeCaptionParity, judgeCluster,
    judgeDiscrimination, judgeHeldTrim, judgeLadder, judgeWakes,
} from './checks.mjs';
import {
    CAPTION_MODES, CAPTION_SETTINGS, DASHBOARD_SCENE, GALLERY_VOICES, LADDER_OPEN_SEC, LADDER_SECONDS,
    LADDER_TRIM_BAND_SCENE, LADDER_TRIM_SCENE, OUTCOME_SCENE, SIGNALS_LONG_TURN_SCENE, STALE_SCENE, WAKE_SCENE,
    captionScene, clusterScene, galleryScene, ladderSilentScene,
} from './scenes.mjs';
import {
    captionRows, clusterRow, galleryRows, ladderCalls, ladderCaptioned, ladderTrimRows,
    laneEvents, retiredAccentRows, retiredGalleryRows, wakeRows,
} from './probe-gallery.mjs';
import { renderSilent } from './virtual.mjs';
import { discriminationMatrix } from '../metrics/discrim.mjs';
import { LOUDNESS_TARGETS } from '../../../claudeville/src/presentation/shared/audio/Loudness.js';

const URGENT_LABELS = ['needs you', 'error', 'rate limit'];
const lufs = v => (Number.isFinite(v) ? fmt(v) : '—');

export function signalUnits({ render, browser, baseUrl, has, verdict, info, seed: SEED, clusters }) {
    const silent = {};
    const units = [];
    const renderOff = (key, spec) => (silent[key] ||= renderSilent(browser, baseUrl, spec, { seed: SEED }));
    if (has('discrim')) {
        units.push({
            name: 'discrim (live voices and retired scores)',
            async run() {
                const live = GALLERY_VOICES.filter(v => !v.semis);
                const retired = GALLERY_VOICES.filter(v => v.semis);
                const r = await render('gallery', galleryScene(live), { program: false });
                const rows = galleryRows(r, live);
                const ok = rows.filter(x => !x.missing);
                const missing = rows.filter(x => x.missing).map(x => `${x.label} (${x.missing})`);
                verdict('discrim', missing.length === 0, `${ok.length}/${live.length} live gallery voices sounded${missing.length ? `; missing: ${missing.join(', ')}` : ''}`);
                for (const x of ok) {
                    const f = x.features;
                    info('discrim', `${x.label} [${x.stratum}]: ${x.notes.map(n => `${n.ms}:${n.name ?? '·'}`).join(' ')}; brightness ${fmt(f.bright, 2)}, strike ${fmt(f.strike)} dB, ring ${fmt(f.ring, 2)} s, M-max ${lufs(x.momentaryMaxLufs)} LUFS at the output`);
                }
                const family = new Map(ok.map(x => [x.label, x.family ?? x.label]));
                const features = stratum => ok.filter(x => x.stratum === stratum).map(x => x.features);
                const matrix = discriminationMatrix(features('signal'), features('scenery'));
                const compared = matrix.filter(m => family.get(m.signal) !== family.get(m.other));
                const j = judgeDiscrimination(compared);
                verdict('discrim', j.pass, `live signal families: ${compared.length} pairs, want ≥ 2/3${j.failures.length ? `; below: ${j.failures.join(', ')}` : ''}`);
                const urgent = matrix.filter(m => URGENT_LABELS.includes(m.signal) && URGENT_LABELS.includes(m.other));
                verdict('discrim', urgent.length === 6 && urgent.every(m => m.n >= 2), `needs-you / error / limit pairwise: ${urgent.map(m => `${m.signal} vs ${m.other} ${m.n}/3 (${m.dims.join('+') || 'none'})`).join('; ') || 'none rendered'}; want each ≥ 2/3 (3.2)`);
                const signalVoices = live.filter(v => v.stratum === 'signal');
                const night = galleryRows(await render('gallery:night', galleryScene(signalVoices, { night: true }), { program: false }), signalVoices);
                const moved = night.filter(n => {
                    const d = ok.find(x => x.label === n.label);
                    return !d || n.missing || d.notes.length !== n.notes.length || !d.notes.every((x, i) => x.ms === n.notes[i].ms && x.name === n.notes[i].name);
                }).map(n => n.label);
                verdict('discrim', moved.length === 0, `signal voices by night vs day (${night.length}): ${moved.length ? moved.join(', ') : 'identical notes and times'}`);
                const silent = retiredGalleryRows(await render('gallery:retired', galleryScene(retired, { mode: 'bgm' }), { program: false }), retired);
                const wrong = silent.filter(x => !x.pass);
                verdict('discrim', wrong.length === 0, `${silent.length - wrong.length}/${silent.length} retired score fixtures preserve pitches, timing, identity and captions with zero synth starts and ducks${wrong.length ? `; failed: ${wrong.map(x => `${x.label} (pitch ${x.pitchPass}, timing ${x.timingPass}, caption ${x.caption ?? '—'}, quick pair ${x.quickPair}, starts ${x.synthStarts}, ducks ${x.ducks})`).join(', ')}` : ''}`);
                const quoting = matrix.filter(m => m.sameOpening).map(m => `${m.signal} ~ ${m.other}`);
                info('discrim', `same opening interval on the same pitch class (quotes the call): ${quoting.join(', ') || 'none'}`);
                if (r.errors.length) info('discrim', `page errors: ${r.errors.slice(0, 3).join(' | ')}`);
            },
        });
    }
    if (has('ladder')) {
        for (const family of ['needsYou', 'errors', 'quota']) {
            units.push({
                name: `ladder (${family}, sound off, 61 min)`,
                async run() {
                    const r = await renderOff(`ladder:${family}`, ladderSilentScene(family));
                    const calls = ladderCalls(r.meta);
                    const expected = expectedLadder(family, LADDER_SECONDS - LADDER_OPEN_SEC).map(e => ({ ...e, atSec: e.atSec + LADDER_OPEN_SEC }));
                    const j = judgeLadder(calls, expected);
                    const captioned = ladderCaptioned(r.meta, calls);
                    const line = xs => xs.map(c => `L${c.level}@${fmt(c.atSec / 60, 2)}m`).join(' ') || 'none';
                    verdict('ladder', j.pass && calls.length > 0 && captioned === calls.length && !r.meta.contextCreated,
                        `${family}, sound off: calls ${line(calls)}; expected ${line(expected)}${j.missing.length ? `; missing ${line(j.missing)}` : ''}${j.extra.length ? `; unexpected ${line(j.extra)}` : ''}; reminders ≥ ${fmt(j.minGapSec, 0)} s apart, ${j.perHour} in the busiest hour (≤ ${LADDER.perHour}); ${captioned}/${calls.length} captioned by Toast (auto); AudioContext ${r.meta.contextCreated ? 'created' : 'never created'}; want the D6 schedule, S7 caps, every call captioned`);
                    if (r.errors.length) info('ladder', `${family}: page errors: ${r.errors.slice(0, 3).join(' | ')}`);
                },
            });
        }
        units.push({
            name: 'ladder (acknowledged, sound off)',
            async run() {
                const ackAt = LADDER_OPEN_SEC + 200;
                const r = await renderOff('ladder:ack', ladderSilentScene('needsYou', { ackAt, seconds: ackAt + 620 }));
                const calls = ladderCalls(r.meta);
                const quiet = calls.filter(c => c.atSec > ackAt && c.atSec < ackAt + 600);
                const before = calls.filter(c => c.atSec <= ackAt);
                verdict('ladder', before.length === 2 && quiet.length === 0, `acknowledged at ${fmt(ackAt / 60, 2)} min: ${before.length} calls before (want L1 + L2), ${quiet.length} in the 10 min after${quiet.length ? ` (${quiet.map(c => `L${c.level}@${fmt(c.atSec / 60, 2)}m`).join(' ')})` : ''}; want 0 (SIG-2 acknowledgement)`);
            },
        });
        units.push({
            name: 'ladder (sound on, held trim)',
            async run() {
                const r = await render('ladder:trim', LADDER_TRIM_SCENE);
                const calls = ladderTrimRows(r);
                const j = judgeHeldTrim(calls);
                verdict('ladder', j.pass, `Signals, sound on: ${calls.map(c => `L${c.level} ${signed(c.margin)} LU (trim ${signed(c.trimDb)} dB, GR ${fmt(c.grDb)} dB)`).join(', ') || 'no calls'}; L2 ${fmt(j.l2UnderL1Lu)} LU under L1, trims spread ${fmt(j.trimSpreadDb, 2)} dB${j.failures.length ? ` — ${j.failures.join(', ')}` : ''}; want L2 ≥ 4 LU under L1, one trim held, L3 GR ≤ ${LOUDNESS_TARGETS.ceiling.urgentGrMaxDb} dB`);
            },
        });
        units.push({
            name: 'ladder (sound on, held trim, Town band)',
            async run() {
                // Over music a quiet reminder's program margin reads the band
                // itself (reel v3: equal trims read L1 − L2 +2.7 LU), so the
                // band's L2-under-L1 is the calls' own levels: the cue stem's
                // M max, the same staging for both.
                const r = await render('ladder:trim:band', LADDER_TRIM_BAND_SCENE);
                const calls = ladderTrimRows(r);
                const j = judgeHeldTrim(calls.map(c => ({ ...c, margin: c.cueMaxLufs })));
                const programGap = (() => {
                    const l1 = calls.find(c => c.level === 1);
                    const l2 = calls.find(c => c.level === 2);
                    return l1 && l2 ? l1.margin - l2.margin : null;
                })();
                verdict('ladder', j.pass, `Town band, sound on: ${calls.map(c => `L${c.level} ${fmt(c.cueMaxLufs)} LUFS M max (margin ${signed(c.margin)} LU, trim ${signed(c.trimDb)} dB, GR ${fmt(c.grDb)} dB)`).join(', ') || 'no calls'}; L2 ${fmt(j.l2UnderL1Lu)} LU under L1 on the cue stem (program margins ${fmt(programGap)} LU apart), trims spread ${fmt(j.trimSpreadDb, 2)} dB${j.failures.length ? ` — ${j.failures.join(', ')}` : ''}; want L2 ≥ 4 LU under L1, one trim held (the entry's), L3 GR ≤ ${LOUDNESS_TARGETS.ceiling.urgentGrMaxDb} dB`);
            },
        });
        units.push({
            name: 'ladder (hidden tab, sound on, wakes)',
            async run() {
                const r = await render('ladder:hidden', WAKE_SCENE, { program: false });
                const w = wakeRows(r);
                const due = [120, 360, 900].map(x => r.meta.warmup + LADDER_OPEN_SEC + x);
                const j = judgeWakes(due, w.rows.filter(x => x.heard).map(x => x.wall));
                verdict('ladder', j.pass, `hidden from ${WAKE_SCENE.actions.find(a => a.visibility === 'hidden').at} s: ${j.rows.map(x => `due ${fmt((x.due - r.meta.warmup) / 60, 2)}m → ${x.heard != null ? `heard +${fmt(x.lagSec, 1)} s` : 'not heard'}`).join(', ')}; reminders scheduled ${w.rows.length} (cue-stem peaks ${w.rows.map(x => fmt(x.peakDb)).join(' / ') || '—'} dBFS), context resumed ${w.wakes}× / suspended ${w.suspensions}×; want each within 60 s of its time`);
                if (r.errors.length) info('ladder', `hidden: page errors: ${r.errors.slice(0, 3).join(' | ')}`);
            },
        });
    }
    if (has('cluster') || has('honesty')) {
        for (const family of ['needsYou', 'errors']) {
            units.push({
                name: `cluster (${family}: ${has('cluster') ? 'one raise vs ' : ''}six same-tick)`,
                async run() {
                    const one = has('cluster') ? clusterRow(await render(`cluster:${family}:1`, clusterScene(1, family)), family) : null;
                    const six = clusterRow(await render(`cluster:${family}:6`, clusterScene(6, family)), family);
                    clusters[family] = six;
                    if (!has('cluster')) return;
                    const j = judgeCluster({ oneMaxLufs: one.mMaxLufs, manyMaxLufs: six.mMaxLufs, agents: six.agents, captionedAgents: six.captioned });
                    verdict('cluster', j.pass && six.grDb <= LOUDNESS_TARGETS.ceiling.urgentGrMaxDb,
                        `${family}, six same-tick raises: M-max ${lufs(six.mMaxLufs)} vs one call ${lufs(one.mMaxLufs)} LUFS (${signed(j.overLu)} LU); ${six.sounding} sounding score(s) (the lead and ${six.flock} flock strike(s)); captions ${six.captioned.length}/${six.agents.length} agents${j.missing.length ? ` (missing ${j.missing.join(', ')})` : ''}; GR ${fmt(six.grDb)} dB (one call ${fmt(one.grDb)} dB); want ≤ +1 LU over one call, every agent captioned, GR ≤ ${LOUDNESS_TARGETS.ceiling.urgentGrMaxDb} dB`);
                },
            });
        }
    }
    if (has('outcomes')) {
        units.push({
            name: 'outcomes (World fixture, Dashboard fixture, calm signal diet)',
            async run() {
                const r = await render('outcomes', OUTCOME_SCENE, { program: false });
                const w = r.meta.warmup;
                const push = laneEvents(r, 'push');
                const pushNotes = push.scores.filter(s => !s.silent).flatMap(s => s.notes).length;
                const pushAutoCaption = (r.meta.captions || []).some(c => c.setting === 'auto' && c.cueKind === 'push' && push.cues.some(p => Math.abs(p.t - c.wall) < 1));
                const pushEventsCaption = (r.meta.captions || []).some(c => c.setting === 'events' && c.cueKind === 'push' && push.cues.some(p => Math.abs(p.t - c.wall) < 1));
                verdict('outcomes', push.cues.length === 1 && pushNotes === 0 && !pushAutoCaption && pushEventsCaption, `outcome:verified {push} → ${push.cues.length} push cue(s) "${push.cues[0]?.label ?? ''}", ${pushNotes} sounding note(s), auto caption ${pushAutoCaption ? 'shown' : 'hidden'}, events caption ${pushEventsCaption ? 'shown' : 'missing'}; want silent cue, hidden under auto, shown under events`);
                const quiet = r.meta.cues.filter(c => c.t >= w + 12 && c.t < w + 25);
                verdict('outcomes', quiet.length === 0, `10 × exit 0: ${quiet.length} cue(s) in the 13 s after (${quiet.map(c => c.kind).join(', ') || 'none'}); want silence`);
                const failed = laneEvents(r, 'toolFailed');
                const failedSounding = failed.scores.filter(s => !s.silent).length;
                verdict('outcomes', failed.cues.length >= 1 && failed.cues.length <= 2 && failedSounding === 0, `10 non-zero exits from one agent in 60 s → ${failed.cues.length} toolFailed cue(s), ${failedSounding} sounding (${failed.cues.map(c => `"${c.label}"`).join(', ')}); want 1–2 silent cues`);
                for (const lane of ['turnDone', 'dispatch', 'subagentReturn', 'release']) {
                    const e = laneEvents(r, lane, { withinSec: 5 });
                    const sounding = e.scores.filter(s => !s.silent).length;
                    verdict('outcomes', e.cues.length === 1 && sounding === 0, `World: ${lane} → ${e.cues.length} cue(s)${e.cues[0] ? ` "${e.cues[0].label}"` : ''}, ${sounding} sounding score(s); want 1 silent (announceOnly)`);
                }
                const crowns = retiredAccentRows(r, 'release');
                const crown = crowns[0];
                verdict('outcomes', crowns.length === 1 && crown.pass && crown.offsetMs != null && Math.abs(crown.offsetMs) <= CROWN_SYNC_MS,
                    `release crown: silent carrying note ${signed(crown?.offsetMs, 1)} ms from the declared accent; want ±${CROWN_SYNC_MS} ms, a caption, zero synth starts and zero ducks`);
                const d = await render('outcomes:dashboard', DASHBOARD_SCENE, { program: false });
                for (const lane of ['turnDone', 'subagentReturn']) {
                    const e = laneEvents(d, lane, { withinSec: 5 });
                    const sounding = e.scores.filter(s => !s.silent).length;
                    verdict('outcomes', e.cues.length === 1 && sounding === 0, `Dashboard (agent:* transitions only): ${lane} → ${e.cues.length} cue(s)${e.cues[0] ? ` "${e.cues[0].label}"` : ''}, ${sounding} sounding; want 1 silent`);
                }
                // v0.69 calm signal diet: Signals silences both short and long turns.
                const sig = await render('outcomes:signals-long-turn', SIGNALS_LONG_TURN_SCENE, { program: false });
                const turnRow = (lane) => {
                    const e = laneEvents(sig, lane, { withinSec: 4, kinds: ['turnDone'] });
                    const autoCaptioned = (sig.meta.captions || []).some(c => c.setting === 'auto' && c.cueKind === 'turnDone' && e.cues.some(p => Math.abs(p.t - c.wall) < 1));
                    const eventsCaptioned = (sig.meta.captions || []).some(c => c.setting === 'events' && c.cueKind === 'turnDone' && e.cues.some(p => Math.abs(p.t - c.wall) < 1));
                    return { cues: e.cues.length, sounding: e.scores.filter(x => !x.silent).length, autoCaptioned, eventsCaptioned };
                };
                const [short, long, capped] = ['shortTurn', 'longTurn', 'cappedTurn'].map(turnRow);
                verdict('outcomes', short.cues === 1 && short.sounding === 0 && !short.autoCaptioned && short.eventsCaptioned, `Signals: a 25 s turn ends → ${short.cues} cue(s), ${short.sounding} sounding, auto ${short.autoCaptioned ? 'shown' : 'hidden'}, events ${short.eventsCaptioned ? 'shown' : 'missing'}; want silent, events-only caption`);
                verdict('outcomes', long.cues === 1 && long.sounding === 0 && !long.autoCaptioned && long.eventsCaptioned, `Signals: a 150 s turn ends → ${long.cues} cue(s), ${long.sounding} sounding, auto ${long.autoCaptioned ? 'shown' : 'hidden'}, events ${long.eventsCaptioned ? 'shown' : 'missing'}; want silent (v0.69 calm diet), events-only caption`);
                verdict('outcomes', capped.cues === 1 && capped.sounding === 0 && !capped.autoCaptioned && capped.eventsCaptioned, `Signals: a second long turn 30 s later → ${capped.cues} cue(s), ${capped.sounding} sounding, auto ${capped.autoCaptioned ? 'shown' : 'hidden'}, events ${capped.eventsCaptioned ? 'shown' : 'missing'}; want silent, events-only caption`);
                const errs = [...r.errors, ...d.errors, ...sig.errors];
                if (errs.length) info('outcomes', `page errors: ${errs.slice(0, 3).join(' | ')}`);
            },
        });
    }
    if (has('captions')) {
        for (const mode of CAPTION_MODES) {
            for (const soundOn of [true, false]) {
                units.push({
                    name: `captions (${mode}, sound ${soundOn ? 'on' : 'off'})`,
                    async run() {
                        const spec = captionScene(mode, { soundOn });
                        const meta = soundOn ? (await render(`captions:${mode}`, spec, { program: false })).meta : (await renderOff(`captions:${mode}`, spec)).meta;
                        const rows = captionRows(meta, { settings: CAPTION_SETTINGS, soundOn });
                        const j = judgeCaptionParity(rows);
                        const kinds = [...new Set(rows.map(x => x.kind))];
                        const unplayed = kinds.filter(k => !rows.some(x => x.kind === k && x.played));
                        const shownBy = CAPTION_SETTINGS.map(s => `${s} ${rows.filter(x => x.setting === s && x.shown).length}`).join(', ');
                        verdict('captions', j.pass, `${mode}, sound ${soundOn ? 'on' : 'off'}: ${kinds.length - unplayed.length}/${kinds.length} kinds played${unplayed.length ? ` (not played: ${unplayed.join(', ')})` : ''}; captions shown per setting: ${shownBy}; ${j.failures.length} parity failure(s)${j.failures.length ? `: ${j.failures.slice(0, 6).join('; ')}` : ''}; want captions exactly per S6/3.8 (HAR-13)`);
                        if (!soundOn && mode === CAPTION_MODES[0]) {
                            const leaked = rows.filter(x => x.setting === 'auto' && x.shown && CUE_STRATUM[x.kind] !== 'signal').map(x => x.kind);
                            verdict('captions', leaked.length === 0, `sound off, default setting: outcome or scenery captions shown: ${leaked.join(', ') || 'none'}; want none (3.8)`);
                        }
                    },
                });
            }
        }
    }
    if (has('honesty')) {
        units.push({
            name: 'honesty (must-never 13)',
            async run() {
                const s = await render('honesty:stale', STALE_SCENE, { program: false });
                const sounding = s.meta.scheduled.filter(x => !x.silent && ['summons', 'distress', 'reminder'].includes(x.kind));
                const captions = s.meta.cues.filter(c => ['summons', 'distress', 'reminder'].includes(c.kind)).length;
                verdict('honesty', sounding.length === 0, `must-never 13 (SIG-9): stale agents raising a needs-you and an error in Signals → ${sounding.length} sounding signal score(s) (${captions} caption(s)); want no sound`);
            },
        });
    }
    return units;
}
