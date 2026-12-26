// The village event route shared by Signals and Town band. Each director
// controls when it listens and how its mix voices the resulting cues.

import { eventBus } from '../../../domain/events/DomainEvent.js';
import { EVENTS } from '../../../domain/events/eventNames.js';
import {
    OUTCOME_AGGREGATE_MS,
    OutcomeRouter,
    OutcomeTracker,
    failedPushFacts,
    isAggregatedOutcome,
    toolFailedFact,
    verifiedOutcomeFact,
} from '../../../application/OutcomeSignals.js';
import { createLiveAtmosphereSnapshot } from '../../character-mode/AtmosphereState.js';
import { longTurnDetails } from './CueGovernor.js';
import { expectCueScore } from './CueScore.js';
import { URGENT_SOUNDING } from './cues/CueKit.js';
import { resolveCueSpot } from './SpatialField.js';
import { ActionableCueRouter, attentionStatus } from './ActionableRouting.js';
import { isAudibleAgent } from './AudibleWorld.js';

const ATMO_FRESH_MS = 3000;

// 8.3 — how long an admitted aggregated outcome holds its moment's peak for
// its score: the aggregation window plus CueKit's lead and the band's grid
// wait. A moment never waits longer than its own cap (`CUE_MAX_HOLD_MS`).
export const OUTCOME_EXPECT_MS = OUTCOME_AGGREGATE_MS + 600;

/**
 * The score key an admitted aggregated outcome is expected under. A push
 * batch aggregates by repo, not agent (several agents pushing one repo
 * publish with `agentId: null`), the harbor's cast-off gate reads any push
 * score (`createCueGate('push', null)`), and the push cooldown (3 s) lets one
 * push cue sound per batch window, so a push is expected under `null`: the
 * first push score clears it whatever its key, and a push the governor drops
 * on cooldown leaves no agent-keyed expectation holding other ships to the
 * cap. Every other kind keeps its agent key.
 */
export function outcomeExpectationKey(fact) {
    if (!fact || fact.kind === 'push') return null;
    return fact.agentId ?? null;
}

/**
 * Declare the score a sounding director will publish for an admitted fact
 * (CueScore.expectCueScore). Only aggregated kinds: an outcome emitted at
 * once publishes inside `submit`, so an expectation registered after it
 * would hold its moment to the cap.
 */
function expectOutcomeScore(fact) {
    if (!fact || !isAggregatedOutcome(fact.kind)) return false;
    expectCueScore(fact.kind, outcomeExpectationKey(fact), OUTCOME_EXPECT_MS);
    return true;
}

export class SignalRoute {
    // The controller owns this arbiter; its budgets and cooldowns survive
    // a preset switch or a director stopping.
    constructor({ engine, world = null, cues = null } = {}) {
        this.engine = engine;
        this.world = world;
        this.cueKit = cues?.kit ?? null;
        this.governor = cues?.governor ?? null;
        this._cuesEnabled = true;
        this._phase = 'day';
        this._operatorLooking = null;
        this._actionable = new ActionableCueRouter();
        this._routeOffs = [];
        this._outcomes = null;
        this._atmosphere = null;
        this._atmosphereAt = 0;
        this._atmosphereSource = 'none';
        this._atmosphereOff = null;
    }

    _subscribe() {
        if (this._routeOffs.length) return;
        const on = (event, handler) => this._routeOffs.push(eventBus.on(event, handler));
        const tracker = new OutcomeTracker({
            hasAgent: id => Boolean(this.world?.agents?.has?.(id)),
            isAudible: agent => isAudibleAgent(agent, Date.now()),
        });
        // The agents already here are history. Keep observing transitions
        // even when another director owns the signals.
        tracker.prime(this.world?.agents?.values?.() ?? []);
        this._outcomes = new OutcomeRouter({ emit: outcome => this._playOutcome(outcome) });

        for (const change of ['added', 'updated', 'removed']) {
            on(`agent:${change}`, (agent) => {
                this._rememberAgentAudioContext?.(agent);
                this._submitOutcomes(tracker[change](agent));
                this._queueWaitCheck?.();
            });
        }
        // The renderer and the World model can both report a dispatch or
        // return. The tracker accepts whichever arrives first.
        on('subagent:dispatched', event => this._submitOutcomes(tracker.dispatched(event ?? {})));
        on('subagent:completed', event => this._submitOutcomes(tracker.completed(event ?? {})));
        on('outcome:verified', (outcome) => {
            const fact = verifiedOutcomeFact(outcome);
            if (fact) this._submitOutcomes([fact]);
        });
        on('tool:result', (event) => {
            const fact = toolFailedFact(event);
            if (fact) this._submitOutcomes([fact]);
        });
        let harborFailures = null;
        on('harbor:updated', (repos) => {
            // The World's first state may be empty: no baseline for old failures.
            if (!harborFailures && !repos?.length) return;
            const { facts, state } = failedPushFacts(harborFailures, repos);
            harborFailures = state;
            this._submitOutcomes(facts);
        });

        on('village:scene', (scene) => {
            const kind = scene?.kind;
            if (!this._routesEventCues() || (kind !== 'arrival' && kind !== 'departure')) return;
            const details = this._eventCueDetails(kind, scene);
            this.cue(kind, details);
            if (kind === 'departure') this._forgetDeparture?.(details.agentId);
        });
        on('distress:watchtower', (payload) => {
            if (!this._routesEventCues()) return;
            const kind = payload?.kind;
            if (kind === 'errored' || kind === 'rate_limited') {
                this._playActionable(payload, kind);
            } else if (kind === 'recovered') {
                const details = this._eventCueDetails('recovery', payload);
                this._actionable.forget(details.agentId);
                this.cue('recovery', details);
            }
        });
        // A gathering replaces its members' routine arrival aggregate.
        on('team:gather', (payload) => {
            if (!this._routesEventCues()) return;
            const members = Array.isArray(payload?.members) ? payload.members : null;
            this.cue('council', {
                ...this._eventCueDetails('council', payload),
                teamName: payload?.teamName ?? null,
                teamSize: members?.length ?? payload?.teamSize ?? payload?.size,
                supersedes: members ?? [],
            });
        });
        // A release's aurora already has the verified release peal.
        on('chronicle:aurora', (payload) => {
            if (this._routesEventCues() && payload?.reason !== 'release') {
                this.cue('aurora', this._eventCueDetails('aurora', payload));
            }
        });
        on('attention:raised', (payload) => {
            if (this._routesEventCues()) this._playActionable(payload, attentionStatus(payload, this.world));
        });
    }

    _unsubscribeSignals() {
        for (const off of this._routeOffs.splice(0)) off();
        this._outcomes?.destroy();
        this._outcomes = null;
        this._actionable.clear();
    }

    _subscribeAtmosphere() {
        this._atmosphereOff ??= eventBus.on(EVENTS.ATMOSPHERE_UPDATED, (snapshot) => {
            if (!snapshot) return;
            this._atmosphere = snapshot;
            this._atmosphereAt = Date.now();
            this._atmosphereSource = 'world';
        });
    }

    _unsubscribeAtmosphere() {
        this._atmosphereOff?.();
        this._atmosphereOff = null;
    }

    dispose() {
        this._unsubscribeSignals();
        this._unsubscribeAtmosphere();
    }

    _ownsSignals() {
        return true;
    }

    _routesEventCues() {
        return this._ownsSignals();
    }

    _eventCueDetails(kind, payload) {
        const source = payload && typeof payload === 'object' ? payload : {};
        const agent = source.agent && typeof source.agent === 'object' ? source.agent : {};
        return {
            ...source,
            agentId: source.agentId ?? agent.id ?? source.id ?? null,
            label: agent.name || agent.displayName || agent.agentName
                || source.agentName || source.displayName || source.name || source.label || null,
            provider: source.provider || agent.provider || null,
        };
    }

    // S7: an entry summons while the operator is looking plays the L2 voice;
    // `fn(agentId)` also hears that agent's terminal presence (SND-4).
    setOperatorLooking(fn) {
        this._operatorLooking = typeof fn === 'function' ? fn : null;
    }

    _playActionable(payload, status) {
        const details = this._eventCueDetails('actionable', payload);
        const { agentId } = details;
        const agent = this.world?.agents?.get?.(agentId) ?? details.agent ?? null;
        if (agent && !isAudibleAgent(agent, Date.now())) return false;
        return this._actionable.route({ agentId, status }, (kind, family) => this._playActionableCue(kind, {
            ...details,
            status,
            family,
            ...(kind === 'summons' ? { level: this._operatorLooking?.(agentId) ? 2 : 1 } : {}),
        }, payload));
    }

    _playActionableCue(kind, details) {
        return this.cue(kind, details);
    }

    _expectsOutcomeScore(kind) {
        // Caption-only batches never hold the visual moment for their score.
        return this._cuesEnabled && URGENT_SOUNDING.has(kind) && Boolean(this.cueKit && this.engine?.started);
    }

    _submitOutcomes(facts) {
        if (!this._ownsSignals() || !this._outcomes) return;
        for (const fact of facts) {
            const admitted = this._outcomes.submit(fact);
            if (admitted && this._expectsOutcomeScore(fact.kind)) expectOutcomeScore(fact);
        }
    }

    _playOutcome(outcome) {
        const agentId = outcome.agentId ?? null;
        this._beforeOutcome?.(outcome);
        return this._playOutcomeCue(outcome.kind, {
            agentId,
            label: agentId != null ? this._agentLabel(null, agentId) : null,
            count: outcome.count,
            repo: outcome.repo,
            version: outcome.version,
            ...(outcome.building ? { building: outcome.building } : {}),
            ...longTurnDetails(outcome, this.governor, this.hidden),
        });
    }

    _agentLabel(_payload, agentId) {
        return this.world?.agents?.get?.(agentId)?.name ?? null;
    }

    _playOutcomeCue(kind, details) {
        return this.cue(kind, details);
    }

    _cueDefaults() {
        return {};
    }

    _prepareCue(_kind, payload) {
        payload.spot ??= resolveCueSpot(payload, {
            agentId: payload.agentId ?? payload.agent?.id ?? null,
            world: this.world,
        });
        return true;
    }

    cue(kind, extra = {}) {
        if (!this.cueKit) return false;
        const defaults = this._cueDefaults();
        if (!defaults) return false;
        const payload = { phase: this._phase, ...defaults, ...extra };
        if (!this._cuesEnabled || !URGENT_SOUNDING.has(kind)) payload.announceOnly = true;
        if (!this._prepareCue(kind, payload)) return false;
        return this.cueKit.play(kind, payload);
    }

    _currentAtmosphere() {
        if (this._atmosphere && Date.now() - this._atmosphereAt < ATMO_FRESH_MS) {
            return this._atmosphere;
        }
        this._atmosphereSource = 'local';
        return createLiveAtmosphereSnapshot();
    }
}
