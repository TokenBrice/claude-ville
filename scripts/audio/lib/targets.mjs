// The baseline catalog. Every target is either:
//   method 'offline'  — CueKit voices rendered sample-accurately on an
//                       OfflineAudioContext through the real engine chain;
//   method 'realtime' — the real AmbientAudioController running in headless
//                       Chromium, recorded through the destination tap;
//   method 'app'      — the full app (isolated server, ?sim=1, renderer on),
//                       sound enabled through the real topbar note (Town band).
//
// Realtime world/atmosphere vocabulary (see page/runtime.js):
//   mode              'bgm' (Town band) | 'bgmOnly' (Town band only) | 'signals' (no music, silence between cues)
//   world.counts      {working, waiting, waiting_on_user, idle, errored, ...}
//   atmosphere        {phase, progress, weather:{type,intensity,precipitation,fog,windX}}
//   bgm               {piece, loop}: the pinned Town band piece and the loop recorded
//   actions[]         {at, emit, payload, agentIndex, label} | {at, status:{index,status}} | {at, addAgent} | {at, mode}

const BUSY = { working: 5, idle: 2 };
// The agent status each actionable cue kind stands for (bucket routing, plan 0.3).
const CUE_STATUS = { distress: 'errored', limit: 'rate_limited', summons: 'waiting_on_user' };

function cue(name, kind, payload = {}, { seconds = 5, at = 0.25, volumeStep } = {}) {
    return { name, category: 'cues', method: 'offline', seconds, volumeStep, cues: [{ at, kind, payload }] };
}

export function buildTargets() {
    const t = [];

    // ---------------------------------------------------------------- cues
    t.push(cue('cue-distress-errored', 'distress', { status: 'errored' }));
    t.push(cue('cue-limit', 'limit', { status: 'rate_limited' }));
    t.push(cue('cue-summons-calm', 'summons', { status: 'waiting_on_user', level: 1 }));
    t.push(cue('cue-summons-urgent', 'summons', { status: 'waiting_on_user', level: 4 }, { seconds: 7 }));
    for (const level of [2, 3, 4]) t.push(cue(`cue-reminder-L${level}`, 'reminder', { level, family: 'needsYou' }, { seconds: 7 }));
    t.push(cue('cue-reminder-errors-L3', 'reminder', { level: 3, family: 'errors' }, { seconds: 7 }));
    t.push(cue('cue-linkLost', 'linkLost', {}, { seconds: 4 }));
    const gallery = ['distress', 'limit', 'summons', 'reminder', 'linkLost'];
    t.push({
        name: 'cue-gallery', category: 'cues', method: 'offline', seconds: gallery.length * 6 + 3,
        cues: gallery.map((kind, i) => ({
            at: 0.5 + i * 6, kind, label: kind,
            payload: { status: CUE_STATUS[kind], level: kind === 'reminder' ? 3 : 1, family: 'needsYou' },
        })),
    });
    for (const [label, screenX] of [['left', 0], ['centre', 0.5], ['right', 1]]) {
        t.push({ ...cue(`cue-summons-pan-${label}`, 'summons', { screenX, status: 'waiting_on_user' }, { seconds: 3.5 }), category: 'cues-pan' });
    }

    // ------------------------------------------------------ Town band (BGM)
    const bgm = (name, piece, phase, world = BUSY, loop = 2) => ({
        name, category: 'bgm', method: 'realtime', mode: 'bgm',
        atmosphere: { phase, progress: 0.5, weather: { type: 'clear' } }, world: { counts: world },
        bgm: { piece, loop }, warmup: 0, maxSeconds: 200,
    });
    t.push(bgm('bgm-willowbrook-steady', 'willowbrook', 'day'));
    t.push(bgm('bgm-cobblemarket-steady', 'cobblemarket', 'day'));
    t.push(bgm('bgm-millwheel-steady', 'millwheel', 'day'));
    t.push(bgm('bgm-starfall-steady', 'starfall', 'night'));
    t.push(bgm('bgm-moonwell-steady', 'moonwell', 'night'));
    t.push(bgm('bgm-millwheel-full', 'millwheel', 'day', { working: 12 }));
    t.push(bgm('bgm-willowbrook-rest', 'willowbrook', 'day', { idle: 3 }));
    t.push(bgm('bgm-cobblemarket-light', 'cobblemarket', 'day', { working: 2, idle: 1 }));
    // The fullest band at unity volume (step 10): the limiter and true peak.
    t.push({ ...bgm('bgm-millwheel-full-vol100', 'millwheel', 'day', { working: 12 }), volumeStep: 10 });
    t.push({
        name: 'bgm-willowbrook-summons-arrival', category: 'bgm', method: 'realtime', mode: 'bgm',
        atmosphere: { phase: 'day', progress: 0.5, weather: { type: 'clear' } }, world: { counts: BUSY },
        bgm: { piece: 'willowbrook', loop: 1 }, warmup: 4, seconds: 44,
        actions: [
            { at: 8, emit: 'village:scene', payload: { kind: 'arrival', screenX: 0.25 }, agentIndex: 5, label: 'arrival (village:scene)' },
            { at: 20, status: { index: 0, status: 'waiting_on_user' } },
            { at: 20.05, emit: 'attention:raised', payload: { waitingCount: 1, oldestWaitMs: 0, status: 'waiting_on_user', screenX: 0.7 }, agentIndex: 0, label: 'summons (attention:raised)' },
            { at: 32, emit: 'distress:watchtower', payload: { kind: 'errored' }, agentIndex: 1, label: 'distress (errored)' },
        ],
    });

    // A night piece, then a preset switch to Signals: the band's fade out
    // (800 ms, UX-3) and the silence after it (Signals has no bed) in one
    // render.
    t.push({
        name: 'bgm-night-to-signals', category: 'bgm', method: 'realtime', mode: 'bgm',
        atmosphere: { phase: 'night', progress: 0.5, weather: { type: 'clear' } }, world: { counts: BUSY },
        bgm: { piece: 'moonwell', loop: 0 }, warmup: 2, seconds: 26,
        actions: [{ at: 16, mode: 'signals' }],
    });

    // ------------------------------------------------------------ Signals
    // The Signals preset sounds only urgent cues (summons/distress/limit/
    // reminder/linkLost) and silences routine/outcome/scenery chimes, over no
    // bed at all: the urgent signals ring out of silence, while arrivals and
    // recovery stay silent.
    t.push({
        name: 'signals-day-urgent', category: 'signals', method: 'realtime', mode: 'signals',
        atmosphere: { phase: 'day', progress: 0.5, weather: { type: 'clear' } }, world: { counts: { working: 4, idle: 1 } },
        warmup: 4, seconds: 40,
        actions: [
            { at: 4, status: { index: 0, status: 'waiting_on_user' } },
            { at: 4.05, emit: 'attention:raised', payload: { waitingCount: 1, status: 'waiting_on_user', screenX: 0.8 }, agentIndex: 0, label: 'summons' },
            { at: 14, emit: 'village:scene', payload: { kind: 'arrival', screenX: 0.3 }, agentIndex: 2, label: 'arrival (captioned only)' },
            { at: 22, emit: 'distress:watchtower', payload: { kind: 'errored', screenX: 0.2 }, agentIndex: 1, label: 'distress (errored)' },
            { at: 32, emit: 'distress:watchtower', payload: { kind: 'recovered', screenX: 0.2 }, agentIndex: 1, label: 'recovery' },
        ],
    });

    // --------------------------------------------------------- fidelity
    // The same seed twice: realtime timer interleaving makes two runs close,
    // not identical.
    t.push({ ...bgm('repeat-bgm-willowbrook-steady', 'willowbrook', 'day'), category: 'fidelity', seedOffset: 0, repeatOf: 'bgm-willowbrook-steady' });
    t.push({ name: 'app-live-sim-day', category: 'fidelity', method: 'app', hour: 13.3, weather: 'clear', warmup: 15, seconds: 40 });

    return t;
}
