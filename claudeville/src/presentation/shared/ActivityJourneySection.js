import { el, replaceChildren } from './DomSafe.js';
import { hashRows } from './Formatters.js';
import { isActionableStatus } from '../../domain/services/SignalLedger.js';
import { titleize } from './ActivityPanelShared.js';

const JOURNEY_BREADCRUMB_LIMIT = 5;

const BEHAVIOR_STATE_LABELS = Object.freeze({
    blocked: 'Blocked',
    cooldown: 'Cooling down',
    performing: 'On site',
    roaming: 'Roaming',
    traveling: 'Traveling',
    wandering: 'Wandering',
});

const BEHAVIOR_PHASE_LABELS = Object.freeze({
    coordinating: 'Coordinating',
    editing: 'Editing',
    git: 'Git work',
    'quota/resource': 'Quota check',
    reading: 'Reading',
    researching: 'Researching',
    testing: 'Testing',
    waiting: 'Waiting',
    watching: 'Watching',
});

const AGENT_GOAL_LABELS = Object.freeze({
    'assist-parent': 'Assist parent',
    'complete-task': 'Complete task',
    'monitor-quota': 'Monitor quota',
    'recover-error': 'Recover error',
});

const PUSH_STATUS_LABELS = Object.freeze({
    cancelled: 'Push cancelled',
    canceled: 'Push cancelled',
    failed: 'Push failed',
    rejected: 'Push rejected',
});

const REASON_LABELS = Object.freeze({
    'quota/resource': 'Quota check',
    'quota-resource': 'Quota check',
});

// ─── Selected-agent journey ────────────────────────

export function ensureJourneySection(panel) {
    if (panel._journeySectionEl && panel._journeyBodyEl) return;
    // Always-visible headline sentence.
    const whyEl = el('div', { className: 'activity-panel__journey-why' });
    // Secondary rows live in a closed-by-default native disclosure.
    const detailsBody = el('div', { className: ['activity-panel__token-usage', 'activity-panel__journey'] });
    const details = el('details', { className: 'activity-panel__journey-details' }, [
        el('summary', { className: 'activity-panel__journey-summary', text: 'More detail' }),
        detailsBody,
    ]);
    const body = el('div', { className: 'activity-panel__journey-body' }, [
        whyEl,
        details,
    ]);
    const section = el('div', {
        className: 'activity-panel__section',
        style: { display: 'none' },
    }, [
        el('div', { className: 'activity-panel__section-title', text: 'Journey' }),
        body,
    ]);
    panel._mountSection('journey', section);
    panel._journeySectionEl = section;
    panel._journeyBodyEl = body;
    panel._journeyWhyEl = whyEl;
    panel._journeyDetailsEl = details;
    panel._journeyDetailsBodyEl = detailsBody;
    panel._registerAgentSection(section);
}

export function updateJourney(panel, agent) {
    if (!panel._journeySectionEl || !panel._journeyBodyEl) return;
    if (panel._mode !== 'agent' || !agent) {
        panel._journeySectionEl.style.display = 'none';
        return;
    }

    const snapshot = getAgentBehaviorSnapshot(panel, agent);
    const { why, rows } = agentJourneyRows(panel, agent, snapshot);
    const signature = `${why}|${hashRows(rows, [
        row => row.label,
        row => row.value,
    ])}`;
    if (!why && !rows.length) {
        panel._journeySectionEl.style.display = 'none';
        panel._renderSignatures.journey = '';
        return;
    }
    panel._journeySectionEl.style.display = '';
    if (signature === panel._renderSignatures.journey) return;
    panel._renderSignatures.journey = signature;

    // Headline sentence stays outside the disclosure, always visible.
    panel._journeyWhyEl.textContent = why || '';
    panel._journeyWhyEl.style.display = why ? '' : 'none';

    // Secondary rows live inside the closed-by-default disclosure.
    if (rows.length) {
        panel._journeyDetailsEl.style.display = '';
        replaceChildren(panel._journeyDetailsBodyEl, rows.map(row => journeyRow(row.label, row.value)));
    } else {
        panel._journeyDetailsEl.style.display = 'none';
        replaceChildren(panel._journeyDetailsBodyEl, []);
    }
}

function agentJourneyRows(panel, agent, snapshot) {
    if (!snapshot) return { why: '', rows: [] };
    const behavior = snapshot.behavior || {};
    const currentIntent = behavior.currentIntent || {};
    const buildingType = behavior.building
        || snapshot.building
        || currentIntent.building
        || agent.lastKnownBuildingType
        || null;
    const buildingLabel = journeyBuildingLabel(panel, buildingType);
    const state = snapshot.behaviorState || behavior.state || null;
    const phase = behavior.currentPhase || currentIntent.phase || null;
    const reason = formatReasonLabel(
        currentIntent.label
            || behavior.reason
            || snapshot.behaviorReason
            || currentIntent.reason
            || currentIntent.source
            || '',
    );
    const targetTile = behavior.targetTile || snapshot.targetTile || currentIntent.targetTile || null;
    const reservation = getVisitReservation(panel, agent, snapshot);
    const breadcrumb = formatBreadcrumb(panel, behavior.recentBuildings || snapshot.recentBuildings);
    const goal = formatGoalLabel(
        behavior.currentGoal
            || currentIntent.goal
            || snapshot.goal
            || snapshot.routeIntent?.goal,
    );
    const itinerary = formatItinerary(panel,
        behavior.currentItinerary
            || currentIntent.itinerary
            || snapshot.itinerary
            || snapshot.routeIntent?.itinerary,
    );
    // #13 — an agent that needs action is waiting on the operator, not
    // running an errand: the headline never narrates a trip under the
    // call card. At rest it says where it waits; on the move it is hidden.
    const actionNeeded = isActionableStatus(agent.status);
    const stopped = !snapshot.moving && String(state || '').toLowerCase() !== 'traveling';
    const why = actionNeeded
        ? (stopped && buildingLabel ? `Waiting at ${buildingLabel}` : '')
        : journeyExplanation({
            state,
            moving: snapshot.moving,
            buildingLabel,
            phase,
            reason,
        });

    // The Why sentence is the always-visible headline; everything else is
    // secondary detail. Drop rows the sentence already conveys.
    const rows = [];
    if (goal) rows.push({ label: 'Goal', value: goal });
    // Only surface the standalone Building row when Why does not already name it.
    const whyNamesBuilding = !!(buildingLabel && why && why.includes(buildingLabel));
    if (buildingLabel && !whyNamesBuilding) rows.push({ label: 'Building', value: buildingLabel });

    // Reservation owns the target tile; suppress it in Route to avoid printing
    // the same tile twice.
    const reservationText = formatReservation(reservation, snapshot);
    const route = formatRoute({
        state,
        moving: snapshot.moving,
        targetTile: reservationText ? null : targetTile,
        waypointCount: snapshot.waypointCount,
    });
    if (route) rows.push({ label: 'Route', value: route });
    if (itinerary) rows.push({ label: 'Itinerary', value: itinerary });
    if (reason) rows.push({ label: 'Reason', value: reason });
    if (reservationText) rows.push({ label: 'Reservation', value: reservationText });
    if (breadcrumb) rows.push({ label: 'Breadcrumb', value: breadcrumb });
    return { why, rows };
}

function journeyExplanation({ state, moving, buildingLabel, phase, reason }) {
    const action = formatBehaviorAction(state, moving);
    const phaseLabel = formatPhaseLabel(phase);
    const destination = buildingLabel ? ` ${buildingLabel}` : '';
    const purpose = phaseLabel && phaseLabel !== 'Waiting' ? phaseLabel : reason;
    if (action && destination && purpose) return `${action}${destination} for ${purpose.toLowerCase()}`;
    if (action && destination) return `${action}${destination}`;
    if (action && purpose) return `${action} for ${purpose.toLowerCase()}`;
    return '';
}

function formatBehaviorAction(state, moving) {
    const normalized = String(state || '').toLowerCase();
    if (moving || normalized === 'traveling') return 'Moving to';
    if (normalized === 'performing') return 'Visiting';
    if (normalized === 'blocked') return 'Blocked near';
    if (normalized === 'cooldown') return 'Leaving';
    if (normalized === 'wandering' || normalized === 'roaming') return 'Roaming near';
    return '';
}

function formatRoute({ state, moving, targetTile, waypointCount }) {
    const parts = [];
    const stateLabel = BEHAVIOR_STATE_LABELS[String(state || '').toLowerCase()] || '';
    if (stateLabel) parts.push(stateLabel);
    else if (moving) parts.push('Moving');
    const tile = formatTile(targetTile);
    if (tile) parts.push(`target ${tile}`);
    const stops = Number(waypointCount);
    if (Number.isFinite(stops) && stops > 0) parts.push(`${stops} waypoint${stops === 1 ? '' : 's'}`);
    return parts.join(', ');
}

function formatReservation(reservation, snapshot) {
    if (!reservation && !snapshot?.reservationId) return '';
    const parts = [];
    const slot = reservation?.slotId || snapshot?.visitSlotId || '';
    if (slot) parts.push(`slot ${titleize(String(slot).replace(/[:/]+/g, ' ')).toLowerCase()}`);
    const tile = formatTile(reservation || snapshot?.targetTile);
    if (tile) parts.push(tile);
    const queueIndex = Number(reservation?.queueIndex);
    const queueDepth = Number(reservation?.queueDepth);
    if (Number.isFinite(queueIndex) && queueIndex > 0) {
        const position = queueIndex + 1;
        const total = Number.isFinite(queueDepth) && queueDepth >= 0
            ? Math.max(position, queueDepth + 1)
            : null;
        parts.push(Number.isFinite(queueDepth) && queueDepth > 0
            ? `queue ${position}/${total}`
            : `queue ${position}`);
    }
    if (reservation?.overflow || reservation?.queueOverflow) parts.push('overflow');
    if (!parts.length && snapshot?.reservationId) parts.push(String(snapshot.reservationId));
    return parts.join(', ');
}

function formatBreadcrumb(panel, buildings) {
    const list = Array.isArray(buildings) ? buildings : [];
    const labels = list
        .slice(-JOURNEY_BREADCRUMB_LIMIT)
        .map(type => journeyBuildingLabel(panel, type))
        .filter(Boolean);
    // Collapse consecutive duplicates (PORTAL > PORTAL > MINE > MINE → PORTAL > MINE).
    const deduped = labels.filter((label, index) => label !== labels[index - 1]);
    return deduped.join(' > ');
}

function formatGoalLabel(goal) {
    const key = String(goal || '')
        .trim()
        .replace(/([a-z])([A-Z])/g, '$1-$2')
        .replace(/[_\s]+/g, '-')
        .toLowerCase();
    return AGENT_GOAL_LABELS[key] || '';
}

function formatItinerary(panel, itinerary) {
    const route = Array.isArray(itinerary?.route)
        ? itinerary.route
        : (Array.isArray(itinerary?.stops) ? itinerary.stops : []);
    if (route.length < 2) return '';
    const currentIndex = Number(itinerary?.currentIndex);
    return route
        .map((stop, index) => {
            const label = journeyBuildingLabel(panel,
                typeof stop === 'string'
                    ? stop
                    : (stop?.building || stop?.buildingType || stop?.type || stop?.id),
            );
            if (!label) return '';
            return Number.isFinite(currentIndex) && Math.round(currentIndex) === index
                ? `${label} (now)`
                : label;
        })
        .filter(Boolean)
        .join(' > ');
}

function formatTile(value) {
    const x = Number(value?.tileX);
    const y = Number(value?.tileY);
    if (!Number.isFinite(x) || !Number.isFinite(y)) return '';
    return `tile ${Math.round(x)},${Math.round(y)}`;
}

function formatPhaseLabel(phase) {
    const key = String(phase || '').trim().toLowerCase();
    return BEHAVIOR_PHASE_LABELS[key] || titleize(key);
}

function formatReasonLabel(value) {
    const raw = String(value || '').trim();
    if (!raw) return '';
    const reasonKey = raw.toLowerCase().replace(/[_\s]+/g, '-');
    if (REASON_LABELS[reasonKey]) return REASON_LABELS[reasonKey];
    // Suppress raw/unmapped numeric codes (+135490, bare numbers, +/- digits).
    if (/^[+-]?\d+$/.test(raw)) return '';
    const normalized = raw.toLowerCase().replace(/[\/_-]+/g, ' ');
    const pushMatch = normalized.match(/\bpush\s+(failed|rejected|cancelled|canceled)\b/)
        || normalized.match(/\b(failed|rejected|cancelled|canceled)\s+push\b/);
    if (pushMatch) return PUSH_STATUS_LABELS[pushMatch[1]] || raw;
    return titleize(normalized);
}

function journeyBuildingLabel(panel, type) {
    const key = String(type || '').trim();
    if (!key) return '';
    const building = getBuildingByType(panel, key);
    return building?.shortLabel || building?.label || titleize(key.replace(/^ambient:/, ''));
}

function getBuildingByType(panel, type) {
    const world = panel._getWorld();
    if (!world?.buildings) return null;
    if (typeof world.buildings.get === 'function') return world.buildings.get(type) || null;
    if (Array.isArray(world.buildings)) return world.buildings.find(building => building?.type === type) || null;
    return null;
}

function getAgentBehaviorSnapshot(panel, agent) {
    const sprite = getAgentSprite(panel, agent);
    if (!sprite || typeof sprite.getBehaviorDebugSnapshot !== 'function') return null;
    try {
        return sprite.getBehaviorDebugSnapshot() || null;
    } catch {
        return null;
    }
}

function getAgentSprite(panel, agent) {
    if (!agent?.id) return null;
    return panel._getRenderer()?.agentSprites?.get?.(agent.id) || null;
}

function getVisitReservation(panel, agent, snapshot) {
    const allocator = panel._getRenderer()?.visitTileAllocator;
    if (!allocator || typeof allocator.snapshot !== 'function') return null;
    let reservations = [];
    try {
        reservations = allocator.snapshot?.()?.reservations || [];
    } catch {
        reservations = [];
    }
    if (!Array.isArray(reservations) || !reservations.length) return null;
    const reservationId = snapshot?.reservationId;
    return reservations.find(reservation => (
        (reservationId && reservation.id === reservationId)
        || (agent?.id && reservation.agentId === agent.id)
    )) || null;
}

function journeyRow(label, value) {
    return el('div', { className: 'activity-panel__journey-row' }, [
        el('div', { className: 'activity-panel__journey-label', text: label }),
        el('div', { className: 'activity-panel__journey-value', text: String(value) }),
    ]);
}
