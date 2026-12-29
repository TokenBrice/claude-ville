import { eventBus } from '../../domain/events/DomainEvent.js';
import { EVENTS } from '../../domain/events/eventNames.js';
import { projectKeyForAgent } from '../shared/AgentPresentation.js';
import { ObservedCallTapeStore, ProjectHoursLedger } from './ObservedCallTape.js';

/**
 * UI-16 (Q5) — the lead a subagent folds under: its root session when the
 * adapter names one (`rootSessionId`, feature-detected), else its parent.
 * '' for a lead itself.
 */
export function leadIdFor(agent) {
    const lead = String(agent?.rootSessionId || agent?.parentSessionId || '');
    return lead && lead !== String(agent?.id || '') ? lead : '';
}

export function dashboardProjectKeyFor(world, agent) {
    const leadId = leadIdFor(agent);
    const lead = leadId ? world?.agents?.get?.(leadId) : null;
    return projectKeyForAgent(lead && !lead.isDeparted ? lead : agent);
}

// Observation outlives the lazy renderer, including failed first visits.
export class DashboardObservers {
    constructor(world, { tapes = new ObservedCallTapeStore(), hours = new ProjectHoursLedger() } = {}) {
        this.tapes = tapes;
        this.hours = hours;
        this._listeners = new Set();
        const changed = project => {
            for (const listener of this._listeners) listener(project);
        };
        const observe = agent => {
            if (!agent?.id) return;
            tapes.observe(agent);
            const project = dashboardProjectKeyFor(world, agent);
            if (hours.observeAgent(project, agent)) changed(project);
        };
        const forget = agent => {
            if (!agent?.id) return;
            tapes.forget(agent.id);
            hours.forget(agent.id);
        };
        const record = outcome => {
            if (outcome?.kind !== 'commit' && outcome?.kind !== 'push') return;
            const agent = world?.agents?.get?.(outcome.agentId);
            const project = agent && (!outcome.project || outcome.project === agent.projectPath || outcome.project === agent.repoRoot)
                ? dashboardProjectKeyFor(world, agent) : outcome.project;
            if (project && hours.recordOutcome(project, outcome.kind, outcome.at ?? outcome.ts ?? Date.now(),
                outcome.id ?? outcome.eventId, outcome.agentId)) changed(project);
        };
        for (const agent of world?.agents?.values?.() || []) observe(agent);
        this._off = [
            eventBus.on(EVENTS.AGENT_ADDED, observe),
            eventBus.on(EVENTS.AGENT_UPDATED, observe),
            eventBus.on(EVENTS.AGENT_REMOVED, forget),
            eventBus.on(EVENTS.OUTCOME_VERIFIED, record),
        ];
    }

    onHoursChanged(listener) {
        this._listeners.add(listener);
        return () => this._listeners.delete(listener);
    }

    destroy() {
        for (const off of this._off.splice(0)) off();
        this._listeners.clear();
    }
}
