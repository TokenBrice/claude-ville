import { BUILDING_DEFS, normalizeBuildingType } from '../../config/buildings.js';
import { isAttentionStatus } from '../../domain/services/StatusResolver.js';
import { compareWaitAge } from './AttentionFraming.js';
import {
    AMBIENT_HOLD_MIN_MS,
    AMBIENT_MOVE_GAP_MS,
    USER_IDLE_MS,
    collectLiveAgents,
    extendAmbientHold,
    finiteNumber,
} from './CameraTourPlanner.js';
import { canvasDpr } from './CanvasBudget.js';
import { tileToWorld } from './Projection.js';

// W4.2 (§4.6) — Village Strip (/strip/) framing and Promenade Rail schedule.
const STRIP_RAIL_HEIGHT_PX = 18;
const PROMENADE_GROUND_LIFT_SHARE = 0.12;
const PROMENADE_DRIFT_AMPLITUDE_TEXELS = 48;
const PROMENADE_DRIFT_SPEED_TEXELS_PER_SEC = 4;
const PROMENADE_ATTENTION_CYCLE_MS = 20000;

export const PROMENADE_STATIONS = Object.freeze(
    BUILDING_DEFS
        .filter((def) => def?.entrance && Number.isFinite(def.entrance.tileX) && Number.isFinite(def.entrance.tileY))
        .map((def) => {
            const world = tileToWorld(def.entrance.tileX, def.entrance.tileY);
            return Object.freeze({
                type: def.type,
                label: def.shortLabel || def.label || def.type,
                x: world.x,
                y: world.y,
            });
        })
        .sort((a, b) => a.x - b.x || a.y - b.y || a.type.localeCompare(b.type)),
);

const PROMENADE_STATION_BY_TYPE = new Map(PROMENADE_STATIONS.map((station) => [station.type, station]));

export const PROMENADE_PLAZA_REST = Object.freeze({
    type: 'plaza',
    label: 'PLAZA',
    x: 16,
    y: 600,
});

export function stripZoomForDpr(dpr) {
    const value = Number(dpr);
    return Number.isFinite(value) && value >= 2 ? 0.5 : 1;
}

function triangleWave(
    elapsedMs,
    amplitude = PROMENADE_DRIFT_AMPLITUDE_TEXELS,
    speedPerSec = PROMENADE_DRIFT_SPEED_TEXELS_PER_SEC,
) {
    const amp = Math.max(0, Number(amplitude) || 0);
    const speed = Math.max(0, Number(speedPerSec) || 0);
    if (amp === 0 || speed === 0) return 0;
    const periodSec = (4 * amp) / speed;
    const rawSec = Math.max(0, Number(elapsedMs) || 0) / 1000;
    const phase = ((rawSec % periodSec) + periodSec) % periodSec;
    const quarter = periodSec / 4;
    let value;
    if (phase < quarter) {
        value = phase * speed;
    } else if (phase < 3 * quarter) {
        value = 2 * amp - phase * speed;
    } else {
        value = phase * speed - 4 * amp;
    }
    const rounded = Math.round(value);
    if (rounded === 0) return 0;
    return Math.max(-amp, Math.min(amp, rounded));
}

export function promenadeTargetPose({
    station,
    stripHeight = 240,
    zoom = 1,
    elapsedMs = 0,
    reducedMotion = false,
} = {}) {
    const safeZoom = Number.isFinite(Number(zoom)) && Number(zoom) > 0 ? Number(zoom) : 1;
    const safeHeight = Number.isFinite(Number(stripHeight)) ? Number(stripHeight) : 240;
    const rows = Math.max(1, (safeHeight - STRIP_RAIL_HEIGHT_PX) / safeZoom);
    const drift = reducedMotion
        ? 0
        : triangleWave(elapsedMs, PROMENADE_DRIFT_AMPLITUDE_TEXELS, PROMENADE_DRIFT_SPEED_TEXELS_PER_SEC);
    const baseX = Number.isFinite(Number(station?.x)) ? Number(station.x) : PROMENADE_PLAZA_REST.x;
    const baseY = Number.isFinite(Number(station?.y)) ? Number(station.y) : PROMENADE_PLAZA_REST.y;
    const x = baseX + drift;
    const y = Math.round(baseY - PROMENADE_GROUND_LIFT_SHARE * rows);
    return {
        x,
        y,
        cx: x,
        cy: y,
        zoom: safeZoom,
        rows,
        drift,
    };
}

function occupiedPromenadeTypes({ agentSprites, snapshot, plaqueCounts, plaquePatrons }) {
    const occupied = new Set();
    const mark = (rawType) => {
        const type = normalizeBuildingType(rawType);
        if (type && PROMENADE_STATION_BY_TYPE.has(type)) occupied.add(type);
    };
    const addCountEntries = (counts) => {
        if (!counts) return;
        const entries = typeof counts.entries === 'function' ? counts.entries() : Object.entries(counts);
        for (const [type, raw] of entries) {
            const count = typeof raw === 'object' && raw !== null
                ? Number(raw.count ?? raw.occupied ?? 0)
                : Number(raw || 0);
            if (count > 0) mark(type);
        }
    };
    addCountEntries(plaqueCounts ?? snapshot?.plaqueCounts);
    addCountEntries(plaquePatrons ?? snapshot?.plaquePatrons);

    for (const cohort of snapshot?.workCohorts || []) {
        const count = Number(cohort?.total ?? cohort?.working ?? 0);
        if (count > 0 || (cohort?.agentIds?.length || 0) > 0) mark(cohort?.type);
    }
    for (const signal of snapshot?.buildingSignals || []) {
        const c = signal?.counts;
        if (!c) continue;
        const count = Number(c.occupied ?? 0)
            || (Number(c.working || 0) + Number(c.waiting || 0) + Number(c.errored || 0));
        if (count > 0) mark(signal?.type);
    }
    for (const sprite of agentSprites?.values?.() ?? []) {
        const agent = sprite?.agent;
        if (!agent || agent.isDeparted || sprite._archiveAnim || sprite.isArrivalPending?.()) continue;
        if (sprite.visitRole === 'rest') {
            const restType = sprite._seatedSeat?.()?.building
                || sprite._restBuilding
                || sprite._foldBuildingType
                || sprite._lastBuildingType
                || agent.targetBuildingType
                || 'tavern';
            mark(restType);
            continue;
        }
        if (sprite.visitRole === 'queue') {
            const own = String(agent.targetBuildingType || agent.lastKnownBuildingType || '').trim();
            if (own && own !== 'command') mark(own);
            else mark('command');
            continue;
        }
        const fold = sprite._foldBuildingType || null;
        const route = sprite._lastBuildingType || null;
        const passing = Boolean(sprite.moving && fold && route && route !== fold);
        const type = (passing ? route : fold)
            || route
            || agent.targetBuildingType
            || agent.lastKnownBuildingType
            || agent.buildingType
            || agent.building
            || null;
        if (type) mark(type);
    }
    return occupied;
}

function nextOccupiedStationIndex(currentIndex, occupiedTypes) {
    if (!occupiedTypes || occupiedTypes.size === 0 || !PROMENADE_STATIONS.length) return -1;
    const count = PROMENADE_STATIONS.length;
    const start = currentIndex >= 0 ? (currentIndex + 1) % count : 0;
    for (let step = 0; step < count; step++) {
        const index = (start + step) % count;
        if (occupiedTypes.has(PROMENADE_STATIONS[index].type)) return index;
    }
    return -1;
}

function collectPromenadeAttentionAgents(agentSprites, snapshot) {
    let agents = collectLiveAgents(agentSprites, { includePending: true, attentionOnly: true });
    if (!agents.length && Array.isArray(snapshot?.attentionAgents) && snapshot.attentionAgents.length) {
        agents = snapshot.attentionAgents
            .filter((agent) => (
                agent
                && agent.id
                && isAttentionStatus(agent.status)
                && finiteNumber(agent.x) != null
                && finiteNumber(agent.y) != null
            ))
            .map((agent) => ({
                id: String(agent.id),
                x: Number(agent.x),
                y: Number(agent.y),
                name: agent.name || '',
                status: agent.status,
                awaitingSince: agent.awaitingSince || agent.lastSessionActivity || null,
            }));
    }
    return agents.length > 1 ? agents.sort(compareWaitAge) : agents;
}

// State-owning /strip/ Promenade Rail controller composed into CameraDirector.
export class PromenadeRail {
    constructor() {
        this.paused = null;
    }

    stripZoom(camera) {
        const zoom = stripZoomForDpr(camera?._dpr?.() || canvasDpr(camera?.canvas));
        return camera?.resolveRestingZoom?.(zoom) ?? zoom;
    }

    createState(camera) {
        return {
            mode: 'none',
            stationIndex: -1,
            stationKey: '',
            station: null,
            anchor: null,
            settledAt: -Infinity,
            lastDrift: 0,
            attentionAgentId: null,
            attentionStartedAt: -Infinity,
            attentionSettledAt: -Infinity,
            zoom: this.stripZoom(camera),
        };
    }

    getState({ active, ambientState, camera }) {
        const prom = ambientState?.promenade || null;
        return {
            active,
            paused: Boolean(this.paused),
            mode: prom?.mode || 'none',
            station: prom?.station || null,
            stationIndex: prom?.stationIndex ?? this.paused?.stationIndex ?? -1,
            attentionAgentId: prom?.attentionAgentId || null,
            zoom: prom?.zoom ?? this.stripZoom(camera),
        };
    }

    clearPause() {
        this.paused = null;
    }

    // W4.2 (§4.6) — Promenade Rail pause/resume on operator pan or zoom (45 s).
    pause(now, camera, stationIndex = -1) {
        this.paused = {
            pausedAtNow: now,
            inputEpoch: camera?.inputEpoch ?? 0,
            lastUserInputAt: camera?._lastUserInputAt ?? null,
            stationIndex,
        };
    }

    updatePause(now, frame, { camera, resumeAmbient }) {
        const pause = this.paused;
        if (!camera || !pause) return;

        // Refresh the 45 s timer on each selection, pan or zoom while paused.
        const currentEpoch = camera.inputEpoch ?? 0;
        const currentInputAt = camera._lastUserInputAt ?? null;
        if (currentEpoch !== pause.inputEpoch || currentInputAt !== pause.lastUserInputAt) {
            this.pause(now, camera, pause.stationIndex);
            return;
        }

        if (camera.dragging || camera._momentum || camera._zoomAnimation || camera._snapZoom) return;

        // A selection can leave Auto's idle clock untouched. Time the rail
        // independently from the frame that observed the latest input.
        if (now - pause.pausedAtNow < USER_IDLE_MS) return;

        if (camera.followTarget) camera.stopFollow();
        const resumeIndex = pause.stationIndex;
        this.paused = null;
        const state = resumeAmbient();
        if (!state) return;
        if (state.promenade) {
            state.promenade.stationIndex = resumeIndex;
        }
        this.update(now, frame, state, { camera, motionScale: frame.motionScale ?? 1 });
    }

    // W4.2 (§4.6) — Promenade Rail schedule inside Ambient mode for /strip/.
    // Owner stays `'ambient'`, motion stays `'ambient'` (shipped `glideToPose`).
    update(now, frame, state, { camera, motionScale = 1 }) {
        if (!camera || !state) return;

        const prom = state.promenade || (state.promenade = this.createState(camera));
        const reducedMotion = motionScale <= 0 || Boolean(camera._reducedMotion);
        const zoom = this.stripZoom(camera);
        const viewportH = camera._viewportHeight?.() || camera.canvas?.clientHeight || 0;
        const stripHeight = viewportH > 0 ? viewportH + STRIP_RAIL_HEIGHT_PX : 240;
        prom.zoom = zoom;

        if (camera.dragging || camera._momentum || camera._zoomAnimation || camera._snapZoom || camera.followTarget) {
            return;
        }

        // Attention override: glide to oldest action-needed agent with the same
        // 0.12 * rows ground-line framing; cycle every 20 s when several exist.
        const attention = collectPromenadeAttentionAgents(frame.agentSprites, frame.snapshot);
        if (attention.length > 0) {
            this._updateAttention(camera, state, prom, attention, { now, stripHeight, zoom, reducedMotion });
            return;
        }

        if (prom.mode === 'attention') {
            prom.mode = 'station';
            prom.attentionAgentId = null;
            prom.attentionStartedAt = -Infinity;
            prom.attentionSettledAt = -Infinity;
            prom.anchor = null;
            state.caption = null;
            state.subjectIds = null;
            state.shotKey = null;
            state.phase = 'promenade';
            this._startStation(camera, state, prom, occupiedPromenadeTypes(frame), { now, stripHeight, zoom, reducedMotion });
            return;
        }

        if (camera.isDirectorGliding?.()) {
            state.settled = false;
            return;
        }

        const occupied = occupiedPromenadeTypes(frame);

        if (prom.mode === 'none') {
            this._startStation(camera, state, prom, occupied, { now, stripHeight, zoom, reducedMotion });
            return;
        }

        if (!state.settled) {
            state.settled = true;
            state.holdUntil = now + AMBIENT_HOLD_MIN_MS;
            state.holdExtended = false;
            prom.settledAt = now;
            prom.lastDrift = 0;
            return;
        }

        // Reduced motion keeps the initial static frame with zero drift.
        if (reducedMotion) return;

        this._applyDrift(camera, prom, { now, stripHeight, zoom });

        if (now - state.lastMoveAt < AMBIENT_MOVE_GAP_MS) return;
        if (now < state.holdUntil) return;

        this._startStation(camera, state, prom, occupied, { now, stripHeight, zoom, reducedMotion });
    }

    _updateAttention(camera, state, prom, attention, { now, stripHeight, zoom, reducedMotion }) {
        const currentIndex = prom.mode === 'attention'
            ? attention.findIndex((agent) => agent.id === prom.attentionAgentId)
            : -1;

        if (prom.mode !== 'attention' || currentIndex === -1) {
            this._glideAttention(camera, state, prom, attention[0], { now, stripHeight, zoom, reducedMotion });
            return;
        }

        if (camera.isDirectorGliding?.()) {
            state.settled = false;
            return;
        }

        if (!state.settled) {
            state.settled = true;
            prom.settledAt = now;
            prom.attentionSettledAt = now;
            prom.lastDrift = 0;
        }

        const cycleAnchor = Number.isFinite(prom.attentionSettledAt)
            ? prom.attentionSettledAt
            : prom.attentionStartedAt;
        if (attention.length > 1 && now - cycleAnchor >= PROMENADE_ATTENTION_CYCLE_MS) {
            const next = attention[(currentIndex + 1) % attention.length];
            this._glideAttention(camera, state, prom, next, { now, stripHeight, zoom, reducedMotion });
            return;
        }

        const current = attention[currentIndex];
        const moved = prom.anchor.x !== current.x || prom.anchor.y !== current.y;
        prom.anchor.x = current.x;
        prom.anchor.y = current.y;
        this._applyDrift(camera, prom, { now, stripHeight, zoom, reducedMotion, moved });
    }

    _glideAttention(camera, state, prom, target, { now, stripHeight, zoom, reducedMotion }) {
        const pose = promenadeTargetPose({
            station: { x: target.x, y: target.y },
            stripHeight,
            zoom,
            elapsedMs: 0,
            reducedMotion,
        });
        const started = camera.glideToPose(pose, {
            owner: 'ambient',
            motion: 'ambient',
        });
        if (!started) return false;
        const gliding = Boolean(camera.isDirectorGliding?.());
        prom.mode = 'attention';
        prom.attentionAgentId = target.id;
        prom.attentionStartedAt = now;
        prom.attentionSettledAt = gliding ? -Infinity : now;
        prom.anchor = { x: target.x, y: target.y };
        prom.settledAt = now;
        prom.lastDrift = 0;
        state.phase = 'promenade-attention';
        state.subjectType = null;
        state.subjectIds = [target.id];
        state.shotKey = `promenade:attention:${target.id}`;
        state.caption = { text: `Attention · ${target.name || 'Agent'}`, kind: 'attention', agentId: target.id };
        state.lastMoveAt = now;
        state.settled = !gliding;
        state.holdUntil = now + PROMENADE_ATTENTION_CYCLE_MS;
        state.holdExtended = false;
        return true;
    }

    _startStation(camera, state, prom, occupied, { now, stripHeight, zoom, reducedMotion }) {
        const nextIndex = nextOccupiedStationIndex(prom.stationIndex, occupied);
        const isPlaza = nextIndex < 0;
        const station = isPlaza ? PROMENADE_PLAZA_REST : PROMENADE_STATIONS[nextIndex];
        const nextKey = isPlaza ? 'plaza' : station.type;

        if (prom.mode === 'station' && prom.stationKey === nextKey && prom.anchor) {
            extendAmbientHold(state, now);
            return false;
        }

        const pose = promenadeTargetPose({
            station,
            stripHeight,
            zoom,
            elapsedMs: 0,
            reducedMotion,
        });
        const started = camera.glideToPose(pose, {
            owner: 'ambient',
            motion: 'ambient',
        });
        if (!started) {
            extendAmbientHold(state, now);
            return false;
        }
        const gliding = Boolean(camera.isDirectorGliding?.());
        prom.mode = 'station';
        prom.stationIndex = nextIndex;
        prom.stationKey = nextKey;
        prom.station = station;
        prom.anchor = { x: station.x, y: station.y };
        prom.settledAt = now;
        prom.lastDrift = 0;
        state.phase = 'promenade';
        state.subjectType = isPlaza ? null : station.type;
        state.subjectIds = null;
        state.shotKey = `promenade:${nextKey}`;
        state.caption = { text: station.label, kind: 'promenade', station: nextKey };
        state.lastMoveAt = now;
        state.settled = !gliding;
        state.holdUntil = now + AMBIENT_HOLD_MIN_MS;
        state.holdExtended = false;
        return true;
    }

    _applyDrift(camera, prom, { now, stripHeight, zoom, reducedMotion = false, moved = false }) {
        if (!prom.anchor || typeof camera?._setCenter !== 'function') return;
        const elapsedMs = Math.max(0, now - prom.settledAt);
        const target = promenadeTargetPose({
            station: prom.anchor,
            stripHeight,
            zoom,
            elapsedMs,
            reducedMotion,
        });
        if (!moved && target.drift === prom.lastDrift && camera.zoom === zoom) return;
        camera._setCenter(target.cx, target.cy, zoom);
        prom.lastDrift = target.drift;
    }
}
