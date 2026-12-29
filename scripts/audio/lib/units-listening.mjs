import { fmt, signed } from './format.mjs';
import { QUIET_MIX_LIMITS, judgeQuietMix, quietStemRow, WAVE7_LIMITS } from './checks.mjs';
import {
    QUIET_MIX, quietMixScene, AWAKEN, AWAKEN_SCENE, SIGNALS_ANSWER_AT, outputBusyScene,
    signalsScene, softenScene, townBandOnlyScene,
} from './scenes.mjs';
import { levelDiffCurve } from './probe-virtual.mjs';
import { awakenRows, outputRow, signalsRows, softenRow, townBandOnlyRows } from './probe-listening-options.mjs';

export function quietMixUnits({ renderOnce, has, verdict, info }) {
    const units = [];
    const L = QUIET_MIX_LIMITS;
    if (has('quietmix')) {
        units.push({
            name: 'quietmix (5.6: blur in the Town band)',
            async run() {
                const { blurAt, focusAt } = QUIET_MIX;
                const t = await renderOnce('quiet:town', quietMixScene(), { program: false });
                const tt = await renderOnce('quiet:town:twin', quietMixScene({ blur: false }), { program: false });
                const at = s => t.meta.warmup + s;
                const row = quietStemRow(levelDiffCurve(t.stems.music, tt.stems.music, t.sr), { blurSec: at(blurAt), focusSec: at(focusAt) });
                const x = judgeQuietMix({ 'Town band music': { ...row, want: L.quietTownDb } }).rows[0];
                const q = t.meta.stateLog.find(s => s.t > at(blurAt) + 1 && s.t < at(focusAt))?.quietMix;
                const state = q ? `quietMix ${q.active ? 'active' : 'inactive'} (${q.preset ?? '—'})` : 'no quietMix state';
                verdict('quietmix', x.pass, `Town band blur ${blurAt}–${focusAt} s: music ${signed(x.levelDb, 2)} dB vs the twin that never blurred, back within ${L.quietTolDb} dB ${fmt(x.restoreLagSec, 2)} s after focus; want ${L.quietTownDb} ± ${L.quietTolDb} dB, restored ≤ ${L.restoreSec} s; ${state}`);
            },
        });
    }
    return units;
}

export function listeningUnits({ renderOnce, has, verdict, info }) {
    const units = [];
    const L = WAVE7_LIMITS;
    const db = v => (Number.isFinite(v) ? `${fmt(v)} dBFS` : 'silence');
    if (has('signals')) {
        for (const open of [false, true]) {
            units.push({
                name: `signals (7.2: the Signals floor, busy${open ? ', a wait left open' : ''})`,
                async run() {
                    const r = await renderOnce(`signals:${open ? 'open' : 'answered'}`, signalsScene({ openWait: open }));
                    const x = signalsRows(r);
                    const tag = open ? 'busy, a wait left open' : 'busy';
                    const profile = r.meta.finalSnapshot?.preset ?? r.meta.finalSnapshot?.mode ?? '—';
                    verdict('signals', x.floorWindows > 0 && x.floorMaxDb < L.signalsFloorDbfs, `Signals (${tag}): loudest 400 ms window between cues ${db(x.floorMaxDb)} over ${x.floorWindows} windows; want < ${L.signalsFloorDbfs} dBFS (preset ${profile}; sounding kinds ${x.kinds.join(', ') || 'none'})`);
                    const floorRef = Number.isFinite(x.floorMaxDb) ? x.floorMaxDb : L.signalsFloorDbfs;
                    const call = x.calls[0];
                    verdict('signals', call != null && call.peakDb - floorRef >= L.callOverFloorDb, `Signals (${tag}): the needs-you call ${call ? db(call.peakDb) : 'never sounded'} (loudest 400 ms), ${call ? fmt(call.peakDb - floorRef) : '—'} dB over the floor (${db(x.floorMaxDb)}, counted at ${L.signalsFloorDbfs} dBFS when silent); want ≥ ${L.callOverFloorDb} dB`);
                    for (const a of x.arrivals) {
                        verdict('signals', a.caption == null && !a.sounded && a.peakDb < L.signalsFloorDbfs, `Signals (${tag}): the arrival at ${fmt(a.t - r.meta.warmup, 1)} s captioned ${a.caption ? `"${a.caption}"` : 'nothing'}${a.announceOnly ? ' (announceOnly)' : ''}, ${a.sounded ? 'sounded' : 'no sound'}, loudest 400 ms over the 3 s after ${db(a.peakDb)}; want no sound (< ${L.signalsFloorDbfs} dBFS) and hidden under auto captions`);
                    }
                    if (!open) info('signals', `Signals (busy): the answered strike at ${x.answered.map(t => `${fmt(t - r.meta.warmup, 1)} s`).join(', ') || 'none'} (the needs-you is answered at ${SIGNALS_ANSWER_AT} s; silenced under v0.69 calm signal diet)`);
                    if (r.errors.length) info('signals', `page errors: ${r.errors.slice(0, 3).join(' | ')}`);
                },
            });
        }
        units.push({
            name: 'signals (v0.69 3.A: Town band only — music plays, zero cue synthesis/ducking, captions fire)',
            async run() {
                const r = await renderOnce('signals:townBandOnly', townBandOnlyScene());
                const x = townBandOnlyRows(r);
                verdict('signals', x.preset === 'townBandOnly' && Number.isFinite(x.musicLufsI) && x.musicLufsI > -60, `Town band only: preset ${x.preset}, music ${fmt(x.musicLufsI)} LUFS-I; want townBandOnly with audible music`);
                verdict('signals', x.soundingCount === 0 && x.cuePeakDb < L.signalsFloorDbfs && x.duckCount === 0, `Town band only: ${x.soundingCount} sounding cue score(s)${x.soundingKinds.length ? ` (${x.soundingKinds.join(', ')})` : ''}, cue stem peak ${db(x.cuePeakDb)}, ${x.duckCount} duck window(s); want 0 cues, cue stem < ${L.signalsFloorDbfs} dBFS, 0 ducks`);
                const wantCaptions = ['summons', 'distress', 'limit'];
                const missing = wantCaptions.filter(k => !x.urgentCaptions.includes(k));
                verdict('signals', missing.length === 0, `Town band only: urgent captions shown under auto [${x.urgentCaptions.join(', ') || 'none'}]${missing.length ? ` (missing ${missing.join(', ')})` : ''}; want all three`);
                if (r.errors.length) info('signals', `Town band only page errors: ${r.errors.slice(0, 3).join(' | ')}`);
            },
        });
    }
    if (has('awaken')) {
        units.push({
            name: 'awaken (7.4: the island awakens, virtual clock)',
            async run() {
                const r = await renderOnce('awaken', AWAKEN_SCENE);
                const x = awakenRows(r, { ...AWAKEN, stAtSec: L.awakenStAtSec });
                verdict('awaken', x.plays === 1, `awakenings in one page session (enable, then Off at ${AWAKEN.offAt} s and the Town band at ${AWAKEN.onAt} s): ${x.plays}${x.presets.length ? ` (${x.presets.join(', ')})` : ''}; want 1`);
                const under = x.callMMax != null && x.awakenMMax != null ? x.callMMax - x.awakenMMax : null;
                verdict('awaken', Number.isFinite(x.awakenMMax) && under != null && under >= L.awakenUnderCallLu, `the awakening's M max ${fmt(x.awakenMMax)} vs the needs-you call's ${fmt(x.callMMax)} LUFS (cue stem): ${fmt(under)} LU under; want ≥ ${L.awakenUnderCallLu}`);
                const d = x.stAt != null && x.steady != null ? x.stAt - x.steady : null;
                verdict('awaken', d != null && Math.abs(d) <= L.awakenStWithinDb, `program short-term ${L.awakenStAtSec} s after the enable ${fmt(x.stAt)} vs steady ${fmt(x.steady)} LUFS (energy mean over ${AWAKEN.steadyFrom}–${AWAKEN.steadyTo} s): ${signed(d)} dB; want within ±${L.awakenStWithinDb}`);
            },
        });
    }
    if (has('listening')) {
        units.push({
            name: 'listening (7.7: output)',
            async run() {
                const busy = {};
                for (const output of ['speakers', 'mono']) busy[output] = outputRow(await renderOnce(`output:busy:${output}`, outputBusyScene({ output })));
                const d = busy.mono.lufsI - busy.speakers.lufsI;
                verdict('listening', Math.abs(d) <= L.monoCompLu && busy.mono.lrDiffDb < -90, `Mono vs Speakers (the Town band with cues): ${fmt(busy.mono.lufsI)} vs ${fmt(busy.speakers.lufsI)} LUFS-I (${signed(d, 2)} LU; compensation ${fmt(busy.mono.output?.monoCompDb, 2)} dB), mono L−R ${Number.isFinite(busy.mono.lrDiffDb) ? `max ${fmt(busy.mono.lrDiffDb)} dBFS` : 'identical'}; want within ±${L.monoCompLu} LU and L = R`);
            },
        });
        units.push({
            name: 'listening (7.7: soften sudden sounds)',
            async run() {
                const off = softenRow(await renderOnce('soften:off', softenScene(false), { program: false }));
                const on = softenRow(await renderOnce('soften:on', softenScene(true), { program: false }));
                verdict('listening', on.bell?.riseMs != null && on.bell.riseMs >= L.softBellAttackMinMs, `Soften: the awakening bell's attack ${fmt(on.bell?.riseMs, 0)} ms (off ${fmt(off.bell?.riseMs, 0)} ms, −40 → −1 dB re peak); want ≥ ${L.softBellAttackMinMs} ms`);
                const pairs = on.ducks.map((d, i) => ({ d, o: off.ducks[i] })).filter(p => p.o && p.d.kind === p.o.kind && p.d.kind !== 'summons');
                const ratios = pairs.flatMap(({ d, o }) => Object.keys(o.depths).filter(k => o.depths[k] < 0).map(k => ({ kind: d.kind, bus: k, ratio: (d.depths[k] ?? 0) / o.depths[k] })));
                const bad = ratios.filter(x => Math.abs(x.ratio - L.softDuckScale) > L.softDuckTol);
                verdict('listening', ratios.length > 0 && bad.length === 0, `Soften: ${ratios.length} duck depths of non-needs-you cues at ${[...new Set(ratios.map(x => fmt(x.ratio, 2)))].join('/') || '—'} × their depth off (${[...new Set(pairs.map(p => p.d.kind))].join(', ') || 'none paired'}); want ${L.softDuckScale} ± ${L.softDuckTol}${bad.length ? ` — ${bad.slice(0, 3).map(x => `${x.kind} ${x.bus} ×${fmt(x.ratio, 2)}`).join(', ')}` : ''}`);
                const dc = on.callMMax != null && off.callMMax != null ? on.callMMax - off.callMMax : null;
                verdict('listening', dc != null && Math.abs(dc) <= L.callWholeLu, `Soften: the needs-you call's M max ${fmt(on.callMMax)} vs ${fmt(off.callMMax)} LUFS off (${signed(dc, 2)} LU); want whole, within ±${L.callWholeLu} LU`);
            },
        });
    }
    return units;
}
