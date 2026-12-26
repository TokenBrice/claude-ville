// The signal route (7.2): the one director alive from boot, whether or not
// sound is on. It hears the village's facts over the event bus and turns
// them into one-shot cues through the engine-owned cue arbiter
// (`cues = { kit, governor }`, injected; never built or destroyed here), so
// captions and the urgency ladder work with sound off and on a hidden page.
//
// What it carries: the actionable calls (summons, distress, limit) routed
// once per agent entry, the ladder's reminders, the `answered` strike at
// the end of a wait, outcomes aggregated into one cue with its exact count,
// arrivals, departures, councils and milestones, the feed's link cues and
// the return digest. A hidden page hands every cue that must be heard to the
// controller's wake path instead of the suspended mix.
//
// Playing as the Signals preset it sounds only the attention voices (the
// calls, the ladder, recovery and `answered`) and captions every other kind
// through the governor without sounding it. While the Town band owns the
// signals (`setSignalRouting(false)`) the band routes the calls itself; the
// feed's link cues, the return digest and an outcome batch that closes
// after the switch stay with this director and sound in the band's context.
//
// Honest silence (plan 3.7): only audible (non-stale) agents count toward a
// wait, a stale observation raises nothing, and a lost feed says so once.
//
// Atmosphere source: the World renderer broadcasts its per-frame snapshot as
// `atmosphere:updated`; when that stream goes quiet (Dashboard stops the
// render loop) the director computes its own from the local clock, so cues
// are voiced in the phase of the hour anywhere. Playing as Signals it also
// sets the Island Air phase the cues ring in (on a change only); while the
// Town band owns the signals the band sets it, so the two never fight.

import { eventBus } from '../../../domain/events/DomainEvent.js';
import { UNATTENDED_DIGEST_THRESHOLD_MS } from '../../../application/AttentionService.js';
import { createAtmosphereSnapshot } from '../../character-mode/AtmosphereState.js';
import { cueLifecycleDecision } from './CueGovernor.js';
import { URGENT_SOUNDING, cuePlacementKind, laneForCueKind } from './cues/CueKit.js';
import { buildingOf, explicitSpot, resolveCueSpot } from './SpatialField.js';
import { familyCuePayload } from './ActionableRouting.js';
import { LinkHealth, digestNotes, waitState } from './AudibleWorld.js';
import { SignalRoute } from './SignalRoute.js';

export { URGENT_SOUNDING };
export { OUTCOME_EXPECT_MS, outcomeExpectationKey } from './SignalRoute.js';

const TICK_MS = 1000;
const DIRECTOR_ID = 'signals';
// Pause in place (2.1): the groups close over 80 ms and reopen over 250 ms.
const PAUSE_CLOSE_SEC = 0.08;
const RESUME_OPEN_SEC = 0.25;
// The bed-aware trim's window (CueLevel) for a cue with no music under it.
const NO_MUSIC_BED = 'village';

// The page's app (mode manager): the one seam the audio side reads the
// renderer through, as SpatialField does for cue spots.
function worldApp() {
    return globalThis.window?.__claudeVilleApp ?? null;
}

function copyPosition(position) {
    if (!position || typeof position !== 'object') return null;
    return {
        ...(Number.isFinite(Number(position.tileX)) ? { tileX: Number(position.tileX) } : {}),
        ...(Number.isFinite(Number(position.tileY)) ? { tileY: Number(position.tileY) } : {}),
        ...(Number.isFinite(Number(position.x)) ? { x: Number(position.x) } : {}),
        ...(Number.isFinite(Number(position.y)) ? { y: Number(position.y) } : {}),
        ...(Number.isFinite(Number(position.screenX)) ? { screenX: Number(position.screenX) } : {}),
    };
}

// The payload fields a cue's place is resolved from (SpatialField.resolveCueSpot).
function spatialFields(payload) {
    return {
        agent: payload?.agent,
        screenX: payload?.screenX,
        screenY: payload?.screenY,
        normalizedScreenX: payload?.normalizedScreenX,
        normalizedScreenY: payload?.normalizedScreenY,
        viewportWidth: payload?.viewportWidth,
        viewportHeight: payload?.viewportHeight,
        screenPosition: payload?.screenPosition,
        position: payload?.position,
        lastTile: payload?.lastTile,
        worldX: payload?.worldX,
        center: payload?.center,
        building: payload?.building,
    };
}

export class SignalDirector extends SignalRoute {
    constructor(options) {
        super(options);
        this._deferUrgent = options?.deferUrgent;
        this.running = false;
        this.paused = false;
        this._interval = null;
        this._presenceOffs = [];
        this._signalRouting = true;
        this.hidden = false;
        this._hiddenSummonsHandler = null;
        // The Island Air phase this director last set; null = set it on the
        // next tick (a start, or the signals coming back from the band).
        this._airPhase = null;
        this._agentAudioContext = new Map();
        this._mode = worldApp()?.modeManager?.getCurrentMode?.() === 'dashboard' ? 'dashboard' : 'character';
        // Audible actionable agents (3.3): the wait whose last answer rings
        // `answered`, and the family of the oldest one.
        this._waiting = 0;
        this._waitFamily = null;
        this._waitCheckQueued = false;
        // Link health (3.7): one loss timer, created only while a loss is due.
        this._link = new LinkHealth();
        this._linkTimer = null;
        // Cue signals stay subscribed while audio is disabled so the
        // accessibility event stream remains useful without an AudioContext.
        this._subscribePresence();
        this._subscribe();
    }

    /** True while the feed has been lost (3.7): the ladder freezes on it. */
    get linkLost() {
        return this._link.lost;
    }

    // Signals is playing: the 1 Hz tick follows the wait for the `answered`
    // strike and the phase its calls are voiced in.
    start() {
        if (this.running || !this.engine.context) return;
        this.running = true;
        this.paused = false;
        // A rebuild after a long absence starts on a paused Transport.
        this.engine.transport.resume();
        this._subscribeAtmosphere();
        this._airPhase = null;
        this._interval = setInterval(() => this._tick(), TICK_MS);
        this._tick();
    }

    // The shared governor's prepared routine cue is not this director's to
    // clear: during a crossfade it may belong to the incoming director.
    stop() {
        this.running = false;
        this.paused = false;
        clearInterval(this._interval);
        this._interval = null;
        this._unsubscribeAtmosphere();
    }

    // Pause in place (2.1, ENG-2): stop waking the Transport and the tick and
    // close this director's groups over 80 ms; the controller then freezes
    // the audio clock with `suspend()`. Returns the audio time at which the
    // groups are silent.
    pause() {
        if (!this.running || this.paused) return this.engine.now();
        this.paused = true;
        clearInterval(this._interval);
        this._interval = null;
        this.engine.transport.pause();
        return this.engine.fadeDirector(DIRECTOR_ID, 0, { duration: PAUSE_CLOSE_SEC });
    }

    // Reopen over 250 ms and re-arm the tick from the current audio time:
    // nothing missed while away is caught up.
    resume() {
        if (!this.running || !this.paused) return;
        this.paused = false;
        this.engine.fadeDirector(DIRECTOR_ID, 1, { duration: RESUME_OPEN_SEC });
        this.engine.transport.resume();
        this._interval = setInterval(() => this._tick(), TICK_MS);
        this._tick();
    }

    // The local clock's phase: the same source before and after an absence
    // (a hidden tab stops the World's broadcast), so comparing the two never
    // mistakes a stale broadcast for a change of phase.
    currentPhase() {
        return createAtmosphereSnapshot({}).phase || 'day';
    }

    destroy() {
        this.stop();
        for (const unsubscribe of this._presenceOffs) unsubscribe();
        this._presenceOffs = [];
        clearTimeout(this._linkTimer);
        this._linkTimer = null;
        this.dispose();
        this.cueKit = null;
        this.governor = null;
        this._agentAudioContext.clear();
    }

    setSignalRouting(enabled) {
        const routing = Boolean(enabled);
        if (routing !== this._signalRouting) this._airPhase = null;
        this._signalRouting = routing;
    }

    setCuesEnabled(enabled) {
        this._cuesEnabled = Boolean(enabled);
    }

    setHidden(hidden) {
        this.hidden = Boolean(hidden);
        this.governor?.clearRoutine();
    }

    setHiddenSummonsHandler(handler) {
        this._hiddenSummonsHandler = typeof handler === 'function' ? handler : null;
    }

    cue(kind, extra = {}) {
        if (this._cuesEnabled && !extra.announceOnly && URGENT_SOUNDING.has(kind)
            && this._deferUrgent?.(kind, extra)) return true;
        return super.cue(kind, extra);
    }

    /**
     * A ladder reminder (3.3) in its wait's family voice. Only the director
     * that owns signal routing plays it; a hidden page hands it to the wake.
     */
    playReminder(reminder = {}) {
        if (!this._signalRouting) return false;
        const agentId = reminder?.agentId ?? null;
        return this._signalCue('reminder', {
            ...familyCuePayload(reminder),
            agentId,
            label: this._agentLabel(reminder, agentId),
        });
    }

    _subscribePresence() {
        const on = (event, handler) => {
            this._presenceOffs.push(eventBus.on(event, handler));
        };

        on('mode:changed', (mode) => {
            this._mode = mode === 'dashboard' ? 'dashboard' : 'character';
            this.governor?.clearRoutine();
        });
        // The feed's health (3.7), in its own vocabulary.
        on('ws:state', (payload) => this._observeLink('ws:state', payload));
        on('ws:disconnected', () => this._observeLink('ws:disconnected'));
        on('watcher:state', (payload) => this._observeLink('watcher:state', payload));
        // The return digest's phrase: sound-only, its toast is the caption.
        on('attention:digest', (payload) => this._playDigest(payload));
    }

    _ownsSignals() {
        return this._signalRouting;
    }

    _eventCueDetails(kind, payload) {
        if (kind === 'council' || kind === 'aurora') {
            return { agentId: payload?.agentId ?? null };
        }
        const agentId = payload?.agentId ?? payload?.agent?.id ?? null;
        const scene = kind === 'arrival' || kind === 'departure';
        const label = scene
            ? payload?.agent?.name || payload?.agent?.agentName || payload?.label
            : this._agentLabel(payload, agentId);
        const details = { ...spatialFields(payload), agentId, label, provider: this._agentProvider(payload, agentId) };
        if (kind === 'arrival') details.teamName = this._agentTeam(payload, agentId);
        if (kind === 'actionable') {
            details.waitingCount = payload?.waitingCount;
            details.oldestWaitMs = payload?.oldestWaitMs;
        }
        return details;
    }

    _forgetDeparture(agentId) {
        if (agentId != null) this._agentAudioContext.delete(agentId);
    }

    // Keep the last position/provider through the removal and departure scene.
    _rememberAgentAudioContext(agent) {
        const agentId = agent?.id;
        if (agentId == null) return;
        const previous = this._agentAudioContext.get(agentId) || {};
        this._agentAudioContext.set(agentId, {
            provider: agent?.provider || previous.provider || null,
            teamName: agent.teamName === undefined ? previous.teamName ?? null : agent.teamName,
            position: copyPosition(agent?.position) || previous.position || null,
            spot: explicitSpot(agent) ?? previous.spot ?? null,
            building: buildingOf(agent) ?? previous.building ?? null,
            at: Date.now(),
        });
        // A removed agent can wait briefly for its departure scene. Keep this
        // cache bounded when a long-running village cycles many sessions.
        while (this._agentAudioContext.size > 128) {
            const oldest = this._agentAudioContext.keys().next().value;
            if (oldest == null) break;
            this._agentAudioContext.delete(oldest);
        }
    }

    _agentProvider(payload, agentId) {
        return payload?.provider
            || payload?.agent?.provider
            || this._agentAudioContext.get(agentId)?.provider
            || this.world?.agents?.get?.(agentId)?.provider
            || null;
    }

    _agentTeam(payload, agentId) {
        if (payload?.agent?.teamName !== undefined) return payload.agent.teamName;
        return this._agentAudioContext.get(agentId)?.teamName
            || this.world?.agents?.get?.(agentId)?.teamName
            || null;
    }

    _playActionableCue(kind, details, payload) {
        if (this.hidden && this._hiddenSummonsHandler) {
            this._hiddenSummonsHandler({ ...payload, ...details, audioCueKind: kind });
            return true;
        }
        return super._playActionableCue(kind, details);
    }

    _agentLabel(payload, agentId) {
        return payload?.agent?.name
            || payload?.agent?.agentName
            || this.world?.agents?.get?.(agentId)?.name
            || payload?.label
            || payload?.reason
            || null;
    }

    // A signal-route cue that must reach a hidden page (reminders, linkLost)
    // goes through the wake only when it is audible; silent kinds caption only.
    _signalCue(kind, details) {
        const audible = this._cuesEnabled && URGENT_SOUNDING.has(kind) && !details?.announceOnly;
        if (this.hidden && this._hiddenSummonsHandler && audible) {
            this._hiddenSummonsHandler({ ...details, audioCueKind: kind });
            return true;
        }
        return this.cue(kind, details);
    }

    // The mix a cue this director plays on the Town band's behalf lands in:
    // the band's ducks and its bed window.
    _presetDetails() {
        return this._signalRouting ? {} : { preset: 'townBand', bed: 'music' };
    }

    // An already-admitted batch still closes after a preset switch.
    _playOutcomeCue(kind, details) {
        const payload = { ...details, ...this._presetDetails() };
        payload.spot = this._spotFor(payload, payload.agentId);
        return this.cue(kind, payload);
    }

    _spotFor(payload, agentId) {
        return resolveCueSpot(payload, {
            agentId,
            dashboard: this._mode === 'dashboard',
            world: this.world,
            remembered: this._agentAudioContext.get(agentId),
        });
    }

    // Agent events arrive a poll at a time: count the wait once per batch.
    _queueWaitCheck() {
        if (this._waitCheckQueued) return;
        this._waitCheckQueued = true;
        queueMicrotask(() => {
            this._waitCheckQueued = false;
            this._applyWaiting(waitState(this.world, Date.now()));
        });
    }

    // The last answer ends the wait audibly (S6): Signals (7.2) and the
    // hidden signals-only route ring the `answered` strike. A wait that only
    // went stale was not answered: it ends without a sound.
    _applyWaiting({ waiting = 0, unheard = 0, family = null } = {}) {
        const was = this._waiting;
        this._waiting = waiting;
        if (family) this._waitFamily = family;
        if (was === waiting) return;
        const answered = waiting === 0 && unheard === 0;
        const strikes = this.hidden || this.running;
        if (was > 0 && answered && strikes && this._signalRouting) {
            this._signalCue('answered', familyCuePayload({ family: this._waitFamily }));
        }
    }

    _observeLink(event, payload = {}) {
        const change = this._link.observe(event, payload, Date.now());
        if (change === 'restored') this._signalCue('linkRestored', this._presetDetails());
        this._armLinkTimer();
    }

    // A timer only decides that the loss is due; the cue is placed on the
    // audio clock like any other (S4). The change is said once.
    _armLinkTimer() {
        clearTimeout(this._linkTimer);
        this._linkTimer = null;
        const due = this._link.dueAt();
        if (due == null) return;
        this._linkTimer = setTimeout(() => {
            this._linkTimer = null;
            if (this._link.check(Date.now()) === 'lost') this._signalCue('linkLost', this._presetDetails());
            else this._armLinkTimer();
        }, Math.max(0, due - Date.now()));
    }

    // The return digest (SIG-15): a bounded phrase, past first and the open
    // wait last; nothing when nothing happened.
    _playDigest(payload) {
        if (!(Number(payload?.awayMs) >= UNATTENDED_DIGEST_THRESHOLD_MS)) return false;
        const notes = digestNotes(payload);
        if (!notes.length) return false;
        return this.cue('digest', { notes, soundOnly: true, ...this._presetDetails() });
    }

    _prepareCue(kind, payload) {
        const agentId = payload.agentId ?? payload.agent?.id ?? null;
        if (agentId != null && payload.provider == null) {
            payload.provider = this._agentProvider(payload, agentId);
        }
        // Place the cue when raised. CueKit uses the spot when scheduling it.
        if (cuePlacementKind(kind)) payload.spot ??= this._spotFor(payload, agentId);
        payload.lane = laneForCueKind(kind);
        if (cueLifecycleDecision({ lane: payload.lane, hidden: this.hidden }) !== 'play') {
            return false;
        }
        payload.bed ??= NO_MUSIC_BED;
        return true;
    }

    _tick() {
        if (!this.running) return;
        this._phase = this._currentAtmosphere().phase || 'day';
        if (this._signalRouting && this._airPhase !== this._phase) {
            this._airPhase = this._phase;
            this.engine.setAirPhase?.(this._phase);
        }
        this._applyWaiting(waitState(this.world, Date.now()));
    }

    snapshot() {
        return {
            running: this.running,
            state: this.hidden ? 'hidden' : (this.running ? 'active' : 'stopped'),
            phase: this._phase,
            atmosphereSource: this._atmosphereSource,
            lastCue: this.cueKit?.lastCue || null,
            ceremonies: this.governor?.snapshot().ceremonies ?? null,
            // Honest silence (3.7): the audible wait and the feed's health.
            audible: { waiting: this._waiting },
            link: this._link.snapshot(Date.now()),
            outcomes: this._outcomes?.pending() ?? {},
        };
    }
}
