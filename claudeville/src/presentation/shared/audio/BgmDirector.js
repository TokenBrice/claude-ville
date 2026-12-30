// Director for BGM mode: continuous town music instead of the reactive
// ambience. Music-first by design — no wind/rain/wildlife layers — with
// village event cues ringing over the score like game jingles (each cue ducks
// the band on its own notes, in the Town band depths). Time of day picks the playlist;
// the phase comes from the renderer's atmosphere broadcast, with a pure
// local-clock fallback when the World loop is stopped.
//
// The village's real working count picks a working band (MUSL-3: each band
// adds a player), applied at the band's next four-bar boundary; music never
// replaces the visible counts, and a real wait is never hidden behind a busy
// band. The Town band Sequencer plays the Isle Band arrangement.
//
// Wave 6 (D4) — the band carries the village without adding a layer: the
// workshop model's per-building densities drive the band's percussion (6.9),
// weather, season and the grade keyframe pick its arrangement (MUS-16,
// MUSL-8), and while anyone waits each phrase ends on a deceptive cadence
// that lands home after the answer (MUS-9). A verified release rings its
// fanfare inside the tune after the gold peal (6.8). The work stratum itself
// stays out of Town band.
//
// Wave 3 — while the band owns the signals it rings the same outcomes as
// Signals through SignalRoute, and it adds the hour chime. The band carries
// a wait in its own cadence (D4). The feed's link cues and the return digest
// stay with the signals director, alive from boot.
//
// W6.3 (spec 04 §5.5) — Evensong. During the 21:00 hour, once a local day,
// while the Town band sounds and the day holds verified work (a commit, a
// push or a release), the director composes the day's 16 bars
// (`composeEvensong`, keyed by the hour's `phaseKey`) and queues them like
// the nightfall and fanfare stingers: the band finishes the visit it is in,
// takes its breath, and the Evensong band (`bgm/BandEngine.js`: lead, bass
// and comp, 3 dB under the band, no percussion) plays before the next visit.
// If that breath comes more than four minutes after arming, the day has
// no Evensong. A day without verified work stays silent. `audio:evensong`
// `{ active: true, durationMs }` marks its start (villagers turn toward the
// Archive bell) and `{ active: false }` its end or cancellation. The day's
// events come from `setDayEventsProvider(fn)` (the Chronicle) when one is
// set, else from the director's own ledger of the facts it hears, kept as
// anonymous slots from boot.

import { eventBus } from '../../../domain/events/DomainEvent.js';
import { EVENTS } from '../../../domain/events/eventNames.js';
import { bucketCounts } from '../../../domain/services/SignalLedger.js';
import { verifiedOutcomeFact } from '../../../application/OutcomeSignals.js';
import { dayShiftFor } from '../../character-mode/AtmosphereState.js';
import { seasonTokenForAtmosphere } from '../../character-mode/SeasonalAmbience.js';
import { SignalRoute } from './SignalRoute.js';
import { familyCuePayload, hourChimeFor } from './ActionableRouting.js';
import { audibleAgents } from './AudibleWorld.js';
import { arrangementKeyframeAt } from './DayArc.js';
import { EVENSONG_BREATH_SEC } from './music/BandLayer.js';
import { BandEngine } from './bgm/BandEngine.js';
import { EVENSONG_QUEUE_CAP_MS, composeEvensong, createEvensongDayLedger, evensongDayKey } from './bgm/Evensong.js';
import { phaseKey } from './MusicalScale.js';
import { Sequencer } from './music/Sequencer.js';
import { arrangementWeatherFor } from './music/Voicings.js';
import { ACCENT_CAP_PER_MIN, BUILDING_IDS, buildWorkshopState, createWorkshopMemory } from './WorkshopModel.js';

// Pause in place (2.1): the band closes over 80 ms and reopens over 250 ms.
const PAUSE_CLOSE_SEC = 0.08;
const RESUME_OPEN_SEC = 0.25;

// Four working bands (MUS-8). The KPIs in the top bar state the exact
// counts, so the bands never have to.
const SECTION_BANDS = Object.freeze([
    Object.freeze({ section: 'rest', maxWorking: 0 }),
    Object.freeze({ section: 'light', maxWorking: 3 }),
    Object.freeze({ section: 'steady', maxWorking: 11 }),
    Object.freeze({ section: 'full', maxWorking: Infinity }),
]);
const SECTION_NAMES = Object.freeze(SECTION_BANDS.map(entry => entry.section));

// Five activity intensity tiers (0..4): orthogonal to the 4 layering bands,
// scaling track selection and groove across 0 → 100+ active agents (both day
// and night) with Schmitt-trigger enter/exit thresholds and asymmetric holds.
export const ACTIVITY_TIERS = Object.freeze([
    Object.freeze({ tier: 0, name: 'calm', enter: 0, exit: 0 }),
    Object.freeze({ tier: 1, name: 'steady', enter: 3, exit: 2 }),
    Object.freeze({ tier: 2, name: 'lively', enter: 10, exit: 8 }),
    Object.freeze({ tier: 3, name: 'driving', enter: 30, exit: 24 }),
    Object.freeze({ tier: 4, name: 'revel', enter: 70, exit: 56 }),
]);
export const CALM_ENERGY_MAX_TIER = 1;
const TIER_UP_MS = 10_000;
const TIER_SURGE_MS = 4_000;
const TIER_DOWN_MS = 60_000;
const TIER_REST_MS = 30_000;
// A building's percussion density (6.9): a working building plays a sparse
// floor, and its tool-start accent rate fills the groove up to 1.
const PERCUSSION_FLOOR = 0.3;
// Entering the resting section takes a 30s quiet hold; every other change
// takes 4s, so a poll-to-poll flutter can never rewrite the arrangement.
const SECTION_ENTER_REST_MS = 30000;
const SECTION_CHANGE_MS = 4000;
// Band level scaled −0.6 dB from 0.9 to keep the busy Town band centred at
// −31 LUFS-I and urgent-bell limiter GR ≤ 3 dB now that actionable waits no
// longer drop the band to `light`.
const BGM_LEVEL = 0.84;
// The engine's music attention stage while a person has to act (S3): the band
// leans back and stays there, composing with the per-cue ducks. Shallow
// enough that a wait-heavy stretch and an ordinary hour both sit in S2's
// −31 ± 1 (the waiting cadence, not the level, carries the wait).
const ATTENTION_DB = -2;
// W6.3 — the Evensong's lifecycle states (`snapshot().evensong.state`).
const EVENSONG_LIVE_STATES = new Set(['gathering', 'queued', 'playing']);

// An agent id or a repo as an anonymous integer (FNV-1a): the ledger keeps
// no agent or repo string.
function anonymousSlotOf(text) {
    if (text == null || text === '') return null;
    const value = String(text);
    let hash = 0x811c9dc5;
    for (let i = 0; i < value.length; i++) {
        hash ^= value.charCodeAt(i);
        hash = Math.imul(hash, 0x01000193);
    }
    return (hash >>> 0) % 1000003;
}
const agentSlotOf = anonymousSlotOf;

function factTime(value) {
    const at = Number(value);
    return Number.isFinite(at) && at > 0 ? at : Date.now();
}

/**
 * The counts the working section is made of, from the same ledger the
 * signal route reads. `waiting` counts every agent that is waiting
 * (on a person or on work); `actionable` is the subset a person has to act
 * on, which is what leans the band back (the attention stage).
 */
function workingSectionCounts(world) {
    const counts = bucketCounts(world);
    return {
        working: Number(counts.working) || 0,
        waiting: (Number(counts.needsYou) || 0) + (Number(counts.watchlist) || 0),
        needsYou: Number(counts.needsYou) || 0,
        watchlist: Number(counts.watchlist) || 0,
        actionable: Number(counts.actionable) || 0,
    };
}

/** The working band (0 rest … 3 full) for an audible working count. */
export function bandForWorking(working = 0) {
    const n = Math.max(0, Number(working) || 0);
    return SECTION_BANDS.findIndex(entry => n <= entry.maxWorking);
}

/**
 * Per-building percussion densities (0..1) from the workshop model: zero for
 * an idle building, `PERCUSSION_FLOOR` for a working one, rising with its
 * accent rate. Pure.
 */
function percussionDensities(state) {
    const out = {};
    for (const id of BUILDING_IDS) {
        const building = state?.buildings?.[id];
        if (!(building?.working > 0)) continue;
        const rate = Math.max(0, Math.min(1, (Number(building.accentRate) || 0) / ACCENT_CAP_PER_MIN));
        out[id] = PERCUSSION_FLOOR + (1 - PERCUSSION_FLOOR) * rate;
    }
    return out;
}

export function sectionForCounts({ working = 0 } = {}) {
    return SECTION_NAMES[bandForWorking(working)];
}

/** Initial activity tier (0..4) for an audible working count (no hysteresis). */
export function initialTierForWorking(working = 0, { energyMode = 'follow' } = {}) {
    const n = Math.max(0, Number(working) || 0);
    let tier = 0;
    for (let i = ACTIVITY_TIERS.length - 1; i >= 0; i--) {
        if (n >= ACTIVITY_TIERS[i].enter) { tier = i; break; }
    }
    return energyMode === 'calm' ? Math.min(tier, CALM_ENERGY_MAX_TIER) : tier;
}

/** Schmitt-trigger target tier (0..4) from current tier and working count. */
export function tierForWorking(working = 0, current = 0, { energyMode = 'follow' } = {}) {
    const n = Math.max(0, Number(working) || 0);
    const maxTier = energyMode === 'calm' ? CALM_ENERGY_MAX_TIER : ACTIVITY_TIERS.length - 1;
    let tier = Math.max(0, Math.min(maxTier, Math.round(Number(current) || 0)));
    while (tier < maxTier && n >= ACTIVITY_TIERS[tier + 1].enter) tier++;
    while (tier > 0 && n < ACTIVITY_TIERS[tier].exit) tier--;
    return tier;
}

/**
 * Pure activity-tier hysteresis: fast ramp-up on a ≥2-tier surge (4 s),
 * steady ramp-up on 1 tier (10 s), and slow cool-down (60 s; 30 s into T0)
 * so brief dips between agent turns never cause musical whiplash.
 */
export function updateActivityTier(state = {}, { working = 0, now = 0, energyMode = 'follow' } = {}) {
    const maxTier = energyMode === 'calm' ? CALM_ENERGY_MAX_TIER : ACTIVITY_TIERS.length - 1;
    const rawApplied = Math.max(0, Math.min(ACTIVITY_TIERS.length - 1, Math.round(Number(state.applied) || 0)));
    if (rawApplied > maxTier) return { applied: maxTier, pending: null, pendingSince: 0 };
    const applied = rawApplied;
    const wanted = tierForWorking(working, applied, { energyMode });
    if (wanted === applied) return { applied, pending: null, pendingSince: 0 };
    const pendingSince = state.pending === wanted ? (state.pendingSince ?? now) : now;
    const holdMs = wanted > applied
        ? (wanted - applied >= 2 ? TIER_SURGE_MS : TIER_UP_MS)
        : (wanted === 0 ? TIER_REST_MS : TIER_DOWN_MS);
    if (now - pendingSince >= holdMs) return { applied: wanted, pending: null, pendingSince: 0 };
    return { applied, pending: wanted, pendingSince };
}

/**
 * Pure section hysteresis: the applied section plus the one the counts want
 * next, never a fictional current state.
 */
export function updateWorkingSection(state = {}, { counts = null, now = 0 } = {}) {
    const applied = state.applied || 'steady';
    const wanted = sectionForCounts(counts || {});
    if (wanted === applied) return { applied, pending: null, pendingSince: 0 };
    const pendingSince = state.pending === wanted ? (state.pendingSince ?? now) : now;
    const holdMs = wanted === 'rest' ? SECTION_ENTER_REST_MS : SECTION_CHANGE_MS;
    if (now - pendingSince >= holdMs) return { applied: wanted, pending: null, pendingSince: 0 };
    return { applied, pending: wanted, pendingSince };
}

export class BgmDirector extends SignalRoute {
    constructor(options) {
        super(options);
        this._linkOk = options?.linkOk ?? (() => true);
        this._selected = options?.ownsSignals ?? (() => true);
        this.player = null;
        this._lastBellHour = null;
        this._section = { applied: 'steady', pending: null, pendingSince: 0 };
        this._energyMode = options?.energyMode === 'calm' ? 'calm' : 'follow';
        this._tier = { applied: 0, pending: null, pendingSince: 0 };
        this._counts = workingSectionCounts(null);
        this._attentionDb = 0;
        this._workshopMemory = createWorkshopMemory();
        this._densities = {};
        // The sky is followed from construction (boot), so a band that starts
        // at night opens in its night arrangement, not the fallback clock's.
        this._subscribeAtmosphere();
        // W6.3 — Evensong: the day's ledger is kept from boot too, so a band
        // started in the evening still knows the morning's work.
        this._dayEventsProvider = null;
        this._dayLedger = createEvensongDayLedger();
        this._evensong = { day: null, state: 'idle' };
        this._evensongBand = null;
        this._ledgerOffs = [
            eventBus.on(EVENTS.OUTCOME_VERIFIED, outcome => this._recordDayFact(outcome)),
            eventBus.on(EVENTS.DISTRESS_WATCHTOWER, (payload) => {
                const kind = payload?.kind === 'errored' ? 'errored' : payload?.kind === 'recovered' ? 'mended' : null;
                if (!kind) return;
                const agentId = payload?.agentId ?? payload?.agent?.id ?? payload?.id;
                this._dayLedger.record({ kind, agentSlot: agentSlotOf(agentId) }, factTime(payload?.at ?? payload?.ts));
            }),
            // An agent that leaves closes its open error, as in the Chronicle:
            // a session that ended completes, any other removal departs.
            eventBus.on(EVENTS.AGENT_REMOVED, (agent) => {
                const agentSlot = agentSlotOf(agent?.id);
                if (agentSlot == null) return;
                const ended = Number(agent?.sessionEndedAt);
                this._dayLedger.record(
                    { kind: Number.isFinite(ended) && ended > 0 ? 'completed' : 'departed', agentSlot },
                    Number.isFinite(ended) && ended > 0 ? ended : Date.now(),
                );
            }),
        ];
    }

    /**
     * W6.3 — where Evensong reads the day's events: `fn({ day, date })`
     * returns (or resolves to) the day's events in `composeEvensong`'s shape
     * (the Chronicle's rows); `null` returns to the director's own ledger.
     */
    setDayEventsProvider(fn) {
        this._dayEventsProvider = typeof fn === 'function' ? fn : null;
    }

    _recordDayFact(outcome) {
        const fact = verifiedOutcomeFact(outcome);
        if (!fact) return;
        // The repo is reduced at once to an anonymous key (no string kept);
        // the ledger numbers the day's keys by first activity, the order the
        // Chronicle gives its repos, so the fallback and the Chronicle sing
        // the same repo on the same degree.
        this._dayLedger.record({
            kind: fact.kind,
            repoKey: anonymousSlotOf(fact.repo),
            agentSlot: agentSlotOf(fact.agentId),
        }, factTime(outcome?.at));
    }

    start() {
        if (this.running || !this.engine.context) return;
        this.running = true;
        this.paused = false;
        // A rebuild after a long absence starts on a paused Transport.
        this.engine.transport.resume();

        this._workshopMemory = createWorkshopMemory();
        this.player = new Sequencer(this.engine, {
            preset: 'townBand', director: 'bgm', onVisitHandover: t => this._onBandBreath(t),
        });
        // Everything the first chunk reads is in place before the band starts:
        // the sky, and the band the counts want now (the hysteresis is for
        // changes, not for the start).
        this._applyAtmosphere(this._currentAtmosphere());
        const counts = workingSectionCounts(this._linkOk() ? audibleAgents(this.world, Date.now()) : []);
        const sectionCounts = this._cuesEnabled ? counts : { ...counts, actionable: 0 };
        this._section = { applied: sectionForCounts(sectionCounts), pending: null, pendingSince: 0 };
        this._tier = {
            applied: this._linkOk() ? initialTierForWorking(counts.working, { energyMode: this._energyMode }) : 0,
            pending: null,
            pendingSince: 0,
        };
        this.player.setTier?.(this._tier.applied);
        this._applyWorkingSection();
        this.player.start();
        this.player.setLevel(BGM_LEVEL, 0.5);

        this._subscribe();
        this._startTicking();
    }

    setMutedIdle(idle) {
        super.setMutedIdle(idle);
        // The scheduled visit stays on the frozen clock. Release the World
        // effect until the remaining bars can actually play.
        const song = this._evensong;
        if (idle && song.state === 'playing' && song.announced) {
            song.announced = false;
            song.remainingMs = Math.max(0, Math.round((song.endsAt - this.engine.now()) * 1000));
            eventBus.emit(EVENTS.AUDIO_EVENSONG, { active: false, reason: 'muted', day: song.day });
        }
    }

    // Pause in place (2.1): the band holds its place in the tune; the
    // director's group closes over 80 ms and the Transport stops waking.
    // Returns the audio time at which the band is silent (the controller
    // suspends the context after it).
    pause() {
        if (!this.running || this.paused) return this.engine.now();
        this.paused = true;
        clearInterval(this._interval);
        this._interval = null;
        this.engine.transport.pause();
        return this.engine.fadeDirector('bgm', 0, { duration: PAUSE_CLOSE_SEC });
    }

    // Resume from the current audio time (no catch-up), fading in over 250 ms.
    resume() {
        if (!this.running || !this.paused) return;
        this.paused = false;
        this.engine.fadeDirector('bgm', 1, { duration: RESUME_OPEN_SEC });
        this.engine.transport.resume();
        this._startTicking();
    }

    stop() {
        if (!this.running) return;
        this._cancelEvensong('stopped');
        this._evensongBand?.stop();
        this._evensongBand = null;
        this.running = false;
        this.paused = false;
        if (this._interval) clearInterval(this._interval);
        this._interval = null;
        this._unsubscribeSignals();
        this.player?.stop();
        this.player = null;
        this._setAttention(0);
    }

    destroy() {
        this.stop();
        this.dispose();
        for (const off of this._ledgerOffs) off?.();
        this._ledgerOffs = [];
    }

    // Town band vs Town band only (v0.69 3.A): when false, every cue routes
    // announceOnly (zero synthesis, zero ducking), and waiting cadences /
    // attention dips stay off so the Isle Band plays uninterrupted.
    setCuesEnabled(enabled) {
        const next = Boolean(enabled);
        if (next === this._cuesEnabled) return;
        this._cuesEnabled = next;
        if (this.running) this._applyWorkingSection();
    }

    /** Band energy mode: `'follow'` (scales T0..T4 with village activity) or `'calm'` (caps at T1). */
    setEnergyMode(mode) {
        const next = mode === 'calm' ? 'calm' : 'follow';
        if (next === this._energyMode) return;
        this._energyMode = next;
        if (this.running) this._applyWorkingSection();
    }

    /** A ladder reminder (3.3) in its wait's family voice, while the band plays. */
    playReminder(reminder = {}) {
        if (!this._ownsSignals()) return false;
        return this.cue('reminder', {
            ...familyCuePayload(reminder),
            agentId: reminder?.agentId ?? null,
            label: reminder?.label
                ?? this.world?.agents?.get?.(reminder?.agentId)?.name
                ?? null,
        });
    }

    // Paused (a hidden page), the signals director's route carries
    // every signal; the band speaks only while it is heard.
    _ownsSignals() {
        return this.running && !this.paused && this._selected();
    }

    _eventCueDetails(kind, payload) {
        const details = super._eventCueDetails(kind, payload);
        if (kind === 'arrival') {
            details.teamName = payload?.agent?.teamName
                || this.world?.agents?.get?.(details.agentId)?.teamName
                || null;
        }
        return details;
    }

    // The caption and its fanfare share the governor's admission decision.
    _playOutcomeCue(kind, details) {
        const admitted = super._playOutcomeCue(kind, details);
        if (admitted && kind === 'release' && this._ownsSignals() && this._cuesEnabled) {
            this.player?.playOccasion('release', { reason: 'release', at: this.engine.now() });
        }
        return admitted;
    }

    _cueDefaults() {
        return this.running ? { preset: this._cuesEnabled ? 'townBand' : 'townBandOnly' } : null;
    }

    _tick() {
        if (!this.running) return;
        const atmosphere = this._currentAtmosphere();
        this._applyAtmosphere(atmosphere);
        this._applyWorkingSection();

        // The hour chime (D7): silenced by the urgent-only signal diet
        // (captions only in Town band; disabled in Town band only). The soft
        // 21:00 chime still calls Evensong in both Town band presets.
        const chime = hourChimeFor(atmosphere.clock);
        if (chime && this._lastBellHour !== chime.hour) {
            if (!this._cuesEnabled) {
                this._lastBellHour = chime.hour;
            } else if (this.cue('hourBell', { hour: chime.hour, soft: chime.soft, count: false })) {
                this._lastBellHour = chime.hour;
            }
        }
        // A listener may first open the village partway through the hour.
        if (Number(atmosphere.clock?.hours) === 21) this._armEvensong(atmosphere);
        this._evensongTick();
    }

    // ── Evensong (W6.3) ──

    // The Town band is sounding: this director runs, is not paused, and its
    // band is playing.
    _townBandSounding() {
        return this._ownsSignals() && Boolean(this.player?.running) && Boolean(this.engine?.context)
            && this.engine.context.state === 'running' && this.engine.volumeStep !== 0;
    }

    _armEvensong(atmosphere) {
        const day = atmosphere?.clock?.localDate || evensongDayKey(atmosphere?.clock?.date ?? new Date());
        if (!day || this._evensong.day === day) return false;
        // Not sounding: not this day's turn yet (the rest of the hour retries).
        if (!this._townBandSounding()) return false;
        const evensong = {
            day,
            state: 'gathering',
            queuedAtMs: Date.now(),
            queuedAtAudio: this.engine.now(),
            score: null,
            startsAt: null,
            endsAt: null,
            durationMs: null,
            announced: false,
            reason: null,
        };
        this._evensong = evensong;
        let events;
        try {
            events = this._dayEventsProvider
                ? this._dayEventsProvider({ day, date: atmosphere?.clock?.date ?? null })
                : this._dayLedger.events(day);
        } catch {
            events = [];
        }
        if (events && typeof events.then === 'function') {
            events.then(
                list => { if (this._evensong === evensong) this._queueEvensong(list); },
                () => { if (this._evensong === evensong) this._settleEvensong('silent'); },
            );
            return true;
        }
        this._queueEvensong(events);
        return true;
    }

    // Compose the day and queue it on the band's next breath. Pure until the
    // queue: a day with no verified work ends here, silent.
    _queueEvensong(events) {
        const evensong = this._evensong;
        if (evensong.state !== 'gathering') return;
        if (!this._townBandSounding()) {
            this._cancelEvensong('band');
            return;
        }
        const score = composeEvensong(Array.isArray(events) ? events : [], phaseKey(this._phase));
        if (!score) {
            this._settleEvensong('silent');
            return;
        }
        if (Date.now() - evensong.queuedAtMs > EVENSONG_QUEUE_CAP_MS) {
            this._cancelEvensong('late');
            return;
        }
        this._evensongBand ||= new BandEngine(this.engine);
        const arrangement = this.player?.arrangement || {};
        this._evensongBand.prepare({
            family: score.family,
            keyframe: score.family === 'night' ? 'night' : null,
            weather: arrangement.weather,
            season: arrangement.season,
            level: BGM_LEVEL,
        });
        evensong.score = score;
        evensong.state = 'queued';
    }

    // The band's hand-over at audio time `t` (where its next visit would
    // start): play Evensong there, then let the band resume a breath after
    // its last bar. Null hands the breath back to the band.
    _onBandBreath(t) {
        const evensong = this._evensong;
        if (evensong.state !== 'queued') return null;
        const capSec = EVENSONG_QUEUE_CAP_MS / 1000;
        if (t - evensong.queuedAtAudio > capSec || Date.now() - evensong.queuedAtMs > EVENSONG_QUEUE_CAP_MS) {
            this._cancelEvensong('late');
            return null;
        }
        const result = this._evensongBand?.play(evensong.score, { at: t }) ?? { ok: false, why: 'stopped' };
        if (!result.ok) {
            this._cancelEvensong(result.why || 'stopped');
            return null;
        }
        evensong.state = 'playing';
        evensong.startsAt = result.startsAt;
        evensong.endsAt = result.endsAt;
        evensong.durationMs = result.durationMs;
        return { resumeAt: result.endsAt + EVENSONG_BREATH_SEC };
    }

    // Once a second: the four-minute cap while queued, the start and end
    // marks while playing, and the Evensong band's close after its tail.
    _evensongTick() {
        const evensong = this._evensong;
        const now = this.engine?.now?.() ?? 0;
        if (evensong.state === 'gathering' || evensong.state === 'queued') {
            if (Date.now() - evensong.queuedAtMs > EVENSONG_QUEUE_CAP_MS
                || (evensong.state === 'queued' && now - evensong.queuedAtAudio > EVENSONG_QUEUE_CAP_MS / 1000)) {
                this._cancelEvensong('late');
            }
            return;
        }
        if (evensong.state === 'playing') {
            if (!evensong.announced && now >= evensong.startsAt && now < evensong.endsAt) {
                evensong.announced = true;
                eventBus.emit(EVENTS.AUDIO_EVENSONG, { active: true, durationMs: evensong.remainingMs ?? evensong.durationMs, day: evensong.day });
            }
            if (now >= evensong.endsAt) this._settleEvensong('finished');
            return;
        }
        if (this._evensongBand?.running && this._evensongBand.finishedAt(now)) this._evensongBand.stop();
    }

    // End of a live Evensong (finished or silent): `{ active: false }` for one
    // that was queued or playing.
    _settleEvensong(reason) {
        const evensong = this._evensong;
        const wasLive = EVENSONG_LIVE_STATES.has(evensong.state) && reason !== 'silent';
        evensong.state = reason === 'silent' ? 'silent' : 'done';
        evensong.reason = reason;
        evensong.score = reason === 'silent' ? null : evensong.score;
        if (wasLive) eventBus.emit(EVENTS.AUDIO_EVENSONG, { active: false, reason, day: evensong.day });
    }

    _cancelEvensong(reason) {
        const evensong = this._evensong;
        if (!EVENSONG_LIVE_STATES.has(evensong.state)) return false;
        const wasPlaying = evensong.state === 'playing';
        if (wasPlaying) this._evensongBand?.stop();
        evensong.state = 'cancelled';
        evensong.reason = reason;
        eventBus.emit(EVENTS.AUDIO_EVENSONG, { active: false, reason, day: evensong.day });
        return true;
    }

    // The arrangement follows the counts, not the poll: the density change is
    // handed to the band, which applies it at its next four-bar boundary. The
    // one immediate move is the attention stage an actionable agent earns.
    // Only audible (non-stale) agents move the band (S6).
    _applyWorkingSection(now = Date.now()) {
        const linkOk = this._linkOk();
        this._counts = workingSectionCounts(linkOk ? audibleAgents(this.world, now) : []);
        const sectionCounts = this._cuesEnabled ? this._counts : { ...this._counts, actionable: 0 };
        this._section = linkOk ? updateWorkingSection(this._section, { counts: sectionCounts, now })
            : { applied: 'rest', pending: null, pendingSince: 0 };
        this._tier = linkOk
            ? updateActivityTier(this._tier, { working: this._counts.working, now, energyMode: this._energyMode })
            : { applied: 0, pending: null, pendingSince: 0 };
        this.player?.setBand(SECTION_NAMES.indexOf(this._section.applied));
        this.player?.setTier?.(this._tier.applied);
        this.player?.setWaiting(this._cuesEnabled && this._counts.actionable > 0);
        this._densities = percussionDensities(buildWorkshopState({
            agents: this.world?.agents ?? [],
            linkOk,
            now,
            memory: this._workshopMemory,
        }));
        this.player?.setWorkshopDensity(this._densities);
        this._setAttention(this._cuesEnabled && this._counts.actionable > 0 ? ATTENTION_DB : 0);
    }

    _applyAtmosphere(atmosphere) {
        this._phase = atmosphere.phase || 'day';
        this.player.setPhase(this._phase);
        // The band's lead and counter ring in the Island Air of the hour.
        this.engine.setAirPhase?.(this._phase);
        this._applyArrangement(atmosphere);
    }

    // MUS-16 / MUSL-8: weather, season and the grade keyframe pick the
    // arrangement; the band applies a change at its next chunk.
    _applyArrangement(atmosphere) {
        const season = seasonTokenForAtmosphere(atmosphere) || 'summer';
        const minute = Number(atmosphere.clock?.minuteOfDay);
        this.player?.setArrangement({
            weather: arrangementWeatherFor(atmosphere.weather, season),
            season,
            keyframe: arrangementKeyframeAt({ minuteOfDay: Number.isFinite(minute) ? minute : 12 * 60, shift: dayShiftFor(atmosphere) }),
        });
    }

    _setAttention(db) {
        if (db === this._attentionDb) return;
        this._attentionDb = db;
        this.engine.setAttention(db);
    }

    get nowPlaying() {
        return this._evensongBand?.nowPlaying ?? this.player?.nowPlaying ?? null;
    }

    countsSnapshot() {
        return { ...this._counts };
    }

    snapshot() {
        return {
            running: this.running,
            phase: this._phase,
            atmosphereSource: this._atmosphereSource,
            levels: { bgm: this.player?.level ?? 0 },
            lastCue: this.cueKit?.lastCue || null,
            nowPlaying: this.nowPlaying,
            music: this.player?.snapshot() ?? null,
            voice: 'isle',
            cuesEnabled: this._cuesEnabled,
            percussion: { ...this._densities },
            ceremonies: this.governor?.snapshot().ceremonies ?? null,
            evensong: {
                day: this._evensong.day,
                state: this._evensong.state,
                reason: this._evensong.reason ?? null,
                startsAt: this._evensong.startsAt ?? null,
                endsAt: this._evensong.endsAt ?? null,
                durationMs: this._evensong.durationMs ?? null,
                band: this._evensongBand?.snapshot() ?? null,
            },
            // The band actually playing plus the one the counts want next.
            section: {
                applied: this.player ? SECTION_NAMES[this.player.band] : this._section.applied,
                requested: this._section.applied,
                pending: this.player?.pendingBand != null ? SECTION_NAMES[this.player.pendingBand] : this._section.pending,
                counts: { ...this._counts },
            },
            tier: {
                applied: this.player?.tier ?? this._tier.applied,
                name: ACTIVITY_TIERS[this.player?.tier ?? this._tier.applied]?.name ?? 'calm',
                requested: this._tier.applied,
                pending: this._tier.pending,
                mode: this._energyMode,
            },
        };
    }
}
