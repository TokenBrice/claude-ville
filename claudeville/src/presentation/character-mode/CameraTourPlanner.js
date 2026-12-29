import { BUILDING_DEFS } from '../../config/buildings.js';
import { COMMAND_QUEUE } from '../../config/townPlan.js';
import { isAttentionStatus } from '../../domain/services/StatusResolver.js';
import { AgentStatus } from '../../domain/value-objects/AgentStatus.js';
import { attentionCandidateBounds, compareWaitAge } from './AttentionFraming.js';
import { worldBoxForPoints } from './FramingSubjects.js';
import { TILE_HALF_WIDTH, buildingCenterToWorld, tileToWorld } from './Projection.js';

export const USER_IDLE_MS = 45000;
const FOCUS_DWELL_MS = 40000;

const CENTRAL_RADIUS = 260;
const CENTRAL_FALLOFF_RADIUS = 360;
export const FOCUS_NEIGHBOR_RADIUS = 320;
export const SPARSE_AGENT_LIMIT = 3;
// W5.2 — Auto leaves a frame alone that already shows the village: when at
// least 80 % of the live bodies stand inside its inner 80 % (a 10 % inset on
// every side), no ordinary move runs.
const VILLAGE_SHOWN_SHARE = 0.8;
const VILLAGE_SHOWN_INSET = 0.1;

const GROUP_BOX_PAD = 135;
const SPARSE_BOX_PAD = 170;
const LONE_AGENT_BOX_PAD = 160;

// 5.1 — Ambient broadcast pacing. Holds are measured from the moment a shot
// SETTLES, so the real gap between two moves is a hold plus the glide that
// follows it; AMBIENT_MOVE_GAP_MS is the hard floor no chapter may undercut.
export const AMBIENT_HOLD_MIN_MS = 20000;
const AMBIENT_HOLD_MAX_MS = 30000;
export const AMBIENT_MOVE_GAP_MS = 18000;
const AMBIENT_CHAPTERS_PER_WIDE = 2;
const AMBIENT_WIDE_PADDING_PX = 200;
// 4.1/4.2 — a cohort or chapter shot frames its subject, not the Director's
// padded district box (which stays the comfort test): each member's body
// (the tallest stands 76 texels over its feet, plus its contact shadow) and
// the district's building, with a little air, so the medium scale can hold it.
const AMBIENT_SUBJECT_BODY = Object.freeze({ side: 20, up: 76, down: 6 });
const AMBIENT_SUBJECT_PADDING_PX = 32;
// 4.2 — a cohort shot frames the bodies actually at its building: folded on
// its footprint or visit tiles (`_foldBuildingType`), or standing or arriving
// on its apron, within the footprint's long side plus three tiles of its
// centre. A member chatting or walking at another building is not in the shot.
const AMBIENT_COHORT_APRON_TILES = 3;
const BUILDING_SPAN_TILES = new Map(BUILDING_DEFS.map(def => [def.type, Math.max(def.width || 1, def.height || 1)]));
const BUILDING_CENTER_BY_TYPE = new Map(BUILDING_DEFS.map(def => [def.type, buildingCenterToWorld(def)]));
const COMMAND_QUEUE_HEAD = COMMAND_QUEUE?.slots?.[0]
    ? tileToWorld(COMMAND_QUEUE.slots[0].tileX, COMMAND_QUEUE.slots[0].tileY)
    : (BUILDING_CENTER_BY_TYPE.get('command') || null);
// 5.2 — the chapter's bars stay up this long after the move settles.
const AMBIENT_CHAPTER_LETTERBOX_MS = 3000;

export const ATTENTION_HOLD_PADDING_PX = 32;

const ACTION_WEIGHT = Object.freeze({
    [AgentStatus.ERRORED]: 18,
    [AgentStatus.RATE_LIMITED]: 17,
    [AgentStatus.WAITING_ON_USER]: 15,
    [AgentStatus.WAITING]: 11,
    [AgentStatus.WORKING]: 8,
    [AgentStatus.COMPLETED]: 1,
    [AgentStatus.IDLE]: 0,
});

export function nowMs() {
    if (typeof performance !== 'undefined' && performance.now) return performance.now();
    return Date.now();
}

export function finiteNumber(value) {
    const number = Number(value);
    return Number.isFinite(number) ? number : null;
}

export function validBox(box) {
    return box
        && Number.isFinite(box.minX)
        && Number.isFinite(box.minY)
        && Number.isFinite(box.maxX)
        && Number.isFinite(box.maxY)
        && box.maxX >= box.minX
        && box.maxY >= box.minY;
}

export function boxCenter(box) {
    return {
        x: (box.minX + box.maxX) / 2,
        y: (box.minY + box.maxY) / 2,
    };
}

function agentActionWeight(agent) {
    const statusWeight = ACTION_WEIGHT[agent?.status] ?? 0;
    return statusWeight
        + (agent?.currentTool ? 5 : 0)
        + (agent?.moving ? 3 : 0);
}

// A crowd of spectators must not outvote a single real decision. With no
// decision, find the busiest group at work, or a resting group on a quiet day.
export function villageFocus(agents, previous, now) {
    let oldest = null;
    for (const agent of agents) {
        if (isAttentionStatus(agent.status) && (!oldest || compareWaitAge(agent, oldest) < 0)) oldest = agent;
    }
    if (oldest) return focusFromCandidate({ agentId: oldest.id, score: 0, nearbyCount: 0 }, now);
    const active = agents.filter(agent => agentActionWeight(agent) > ACTION_WEIGHT[AgentStatus.COMPLETED]);
    return selectFocus(previous, scoreAgentCandidates(active.length ? active : agents), now);
}

export function valuesOfAgentSprites(agentSprites) {
    if (!agentSprites) return [];
    if (typeof agentSprites.values === 'function') return [...agentSprites.values()];
    if (Array.isArray(agentSprites)) return agentSprites;
    return [];
}

// The world box of an Ambient subject's bodies standing at `points`.
export function ambientSubjectBox(points) {
    const finite = (points || []).filter(point => finiteNumber(point?.x) != null && finiteNumber(point?.y) != null);
    if (!finite.length) return null;
    const xs = finite.map(point => Number(point.x));
    const ys = finite.map(point => Number(point.y));
    return {
        minX: Math.min(...xs) - AMBIENT_SUBJECT_BODY.side,
        maxX: Math.max(...xs) + AMBIENT_SUBJECT_BODY.side,
        minY: Math.min(...ys) - AMBIENT_SUBJECT_BODY.up,
        maxY: Math.max(...ys) + AMBIENT_SUBJECT_BODY.down,
    };
}

export function arrivalDestination(agent) {
    if (agent?.status === AgentStatus.WAITING_ON_USER && COMMAND_QUEUE_HEAD) return COMMAND_QUEUE_HEAD;
    const type = agent?.targetBuildingType || agent?.lastKnownBuildingType || 'command';
    return BUILDING_CENTER_BY_TYPE.get(type) || COMMAND_QUEUE_HEAD;
}

// 4.3 — destination points for a walking, pending, or gate-entering attention
// sprite so `A` frames where the agent is headed on the initial glide and never
// recoils once the walk begins.
function attentionSpriteDestinations(sprite) {
    if (!sprite) return [];
    const points = [];
    const path = Array.isArray(sprite.waypoints) ? sprite.waypoints : [];
    const end = path.length ? path[path.length - 1] : { x: sprite.targetX, y: sprite.targetY };
    const endX = finiteNumber(end?.x);
    const endY = finiteNumber(end?.y);
    if (endX != null && endY != null) {
        const distinctTarget = finiteNumber(sprite.x) != null && finiteNumber(sprite.y) != null
            ? Math.hypot(endX - sprite.x, endY - sprite.y) > 2
            : false;
        if (sprite.moving || distinctTarget) points.push({ x: endX, y: endY });
    }
    if (sprite.isArrivalPending?.() || sprite._straightWalk) {
        const destination = arrivalDestination(sprite.agent);
        if (destination) points.push(destination);
    }
    return points;
}

export function spriteInAttentionTransit(sprite) {
    if (!sprite) return false;
    if (sprite.moving || sprite.isArrivalPending?.() || sprite._straightWalk) return true;
    const tx = finiteNumber(sprite.targetX);
    const ty = finiteNumber(sprite.targetY);
    if (tx != null && ty != null && finiteNumber(sprite.x) != null && finiteNumber(sprite.y) != null) {
        if (Math.hypot(tx - sprite.x, ty - sprite.y) > 2) return true;
    }
    return Array.isArray(sprite.waypoints) && sprite.waypoints.length > 0;
}

// 4.3 — the world box the `A` hold keeps in view: every held body with its
// plate, and for a walking or pending body the same footprint at its destination.
export function attentionHoldBox(sprites, fitsRoute = null) {
    const box = { minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity };
    const extend = (point) => {
        const bounds = attentionCandidateBounds(point);
        box.minX = Math.min(box.minX, bounds.minX);
        box.minY = Math.min(box.minY, bounds.minY);
        box.maxX = Math.max(box.maxX, bounds.maxX);
        box.maxY = Math.max(box.maxY, bounds.maxY);
    };
    for (const sprite of sprites) {
        const body = { x: sprite.x, y: sprite.y };
        extend(body);
        for (const dest of attentionSpriteDestinations(sprite)) {
            // A path longer than the widest frame can never fit. Keep the
            // actual person in view instead of following an empty midpoint.
            if (fitsRoute && !fitsRoute(body, dest)) continue;
            extend(dest);
        }
    }
    return box;
}

export function attentionRouteFit(camera, tier) {
    const zoom = camera.tierZoom?.(tier) || 1;
    const bounds = attentionCandidateBounds({ x: 0, y: 0 });
    const dx = (camera._viewportWidth() - 2 * ATTENTION_HOLD_PADDING_PX) / zoom - (bounds.maxX - bounds.minX);
    const dy = (camera._viewportHeight() - 2 * ATTENTION_HOLD_PADDING_PX) / zoom - (bounds.maxY - bounds.minY);
    return (body, dest) => Math.abs(dest.x - body.x) <= dx && Math.abs(dest.y - body.y) <= dy;
}

export function collectLiveAgents(agentSprites, { includePending = false, attentionOnly = false } = {}) {
    const agents = [];
    for (const sprite of agentSprites?.values?.() ?? []) {
        if (attentionOnly && !isAttentionStatus(sprite?.agent?.status)) continue;
        if (!sprite || sprite._archiveAnim || sprite.agent?.isDeparted || (!includePending && sprite.isArrivalPending?.())) continue;
        const source = sprite.agent;
        const id = String(source?.id || '');
        const x = finiteNumber(sprite.x);
        const y = finiteNumber(sprite.y);
        if (!id || x == null || y == null) continue;
        agents.push({
            id,
            x,
            y,
            name: source?.name || '',
            status: source?.status || '',
            awaitingSince: source?.awaitingSince || source?.lastSessionActivity || null,
            currentTool: source?.currentTool || null,
            moving: Boolean(sprite.moving),
        });
    }
    return agents;
}

// A cell spans the full falloff radius. Insert each candidate after scoring
// it against earlier occupants of the surrounding nine cells, once per pair.
export function scoreAgentCandidates(agents) {
    const candidates = [];
    const columns = new Map();
    for (const agent of agents || []) {
        const candidate = {
            agentId: agent.id,
            x: agent.x,
            y: agent.y,
            score: 0,
            nearbyCount: 0,
            centrality: 0,
            action: agentActionWeight(agent),
        };
        const cx = Math.floor(agent.x / CENTRAL_FALLOFF_RADIUS);
        const cy = Math.floor(agent.y / CENTRAL_FALLOFF_RADIUS);
        for (let i = -1; i <= 1; i++) {
            const column = columns.get(cx + i);
            if (!column) continue;
            for (let j = -1; j <= 1; j++) {
                const cell = column.get(cy + j);
                if (!cell) continue;
                for (const other of cell) {
                    const dx = other.x - agent.x;
                    const dy = other.y - agent.y;
                    const squared = dx * dx + dy * dy;
                    if (squared > CENTRAL_FALLOFF_RADIUS ** 2 || other.agentId === agent.id) continue;
                    const distance = Math.sqrt(squared);
                    let weight;
                    if (distance <= CENTRAL_RADIUS) {
                        candidate.nearbyCount++;
                        other.nearbyCount++;
                        weight = 1 + (CENTRAL_RADIUS - distance) / CENTRAL_RADIUS * 0.6;
                    } else {
                        weight = (CENTRAL_FALLOFF_RADIUS - distance) / (CENTRAL_FALLOFF_RADIUS - CENTRAL_RADIUS) * 0.5;
                    }
                    candidate.centrality += weight;
                    other.centrality += weight;
                }
            }
        }
        if (!columns.has(cx)) columns.set(cx, new Map());
        const column = columns.get(cx);
        if (!column.has(cy)) column.set(cy, []);
        column.get(cy).push(candidate);
        candidates.push(candidate);
    }
    for (const candidate of candidates) {
        candidate.score = candidate.centrality * 10 + candidate.nearbyCount * 4 + candidate.action + 1;
    }
    return candidates;
}

function compareCandidates(a, b) {
    // Cell traversal can add equal sets of weights in different orders.
    const delta = b.score - a.score;
    if (Math.abs(delta) > 1e-9) return delta;
    return b.nearbyCount - a.nearbyCount || a.agentId.localeCompare(b.agentId);
}

export function selectFocus(previousFocus, candidates, now = nowMs()) {
    // Only the winner and the incumbent enter the dwell decision.
    let top = null;
    let current = null;
    for (const candidate of candidates) {
        if (!top || compareCandidates(candidate, top) < 0) top = candidate;
        if (candidate.agentId === previousFocus?.agentId) current = candidate;
    }
    if (!top) return null;

    if (!previousFocus || !current) {
        return focusFromCandidate(top, now);
    }

    if (top.agentId === current.agentId) {
        return {
            ...previousFocus,
            score: current.score,
            nearbyCount: current.nearbyCount,
        };
    }

    const dwellElapsed = now - (previousFocus.selectedAt ?? -Infinity);
    const hasContextGain = top.nearbyCount >= current.nearbyCount + 2;
    const hasScoreGain = top.score >= Math.max(current.score + 8, current.score * 1.3);
    if (dwellElapsed >= FOCUS_DWELL_MS || hasContextGain || hasScoreGain) {
        return focusFromCandidate(top, now);
    }

    return {
        ...previousFocus,
        score: current.score,
        nearbyCount: current.nearbyCount,
    };
}

function focusFromCandidate(candidate, now) {
    return {
        agentId: candidate.agentId,
        selectedAt: now,
        score: candidate.score,
        nearbyCount: candidate.nearbyCount,
    };
}

function buildFocusBox(focusAgentId, agents, { includeAll = false } = {}) {
    const focus = (agents || []).find(agent => agent.id === focusAgentId) || null;
    if (!focus && !includeAll) return null;

    const points = includeAll
        ? [...(agents || [])]
        : [focus, ...(agents || []).filter(agent => (
            agent.id !== focus.id
            && Math.hypot(agent.x - focus.x, agent.y - focus.y) <= FOCUS_NEIGHBOR_RADIUS
        ))];

    if (!points.length) return null;
    const pad = includeAll
        ? SPARSE_BOX_PAD
        : points.length > 1
            ? GROUP_BOX_PAD
            : LONE_AGENT_BOX_PAD;
    return worldBoxForPoints(points, pad);
}

// W5.2 — the share of `points` (feet, world px) standing inside the frame's
// inner region (`inset` of the width and height trimmed from every side);
// `toScreen(x, y)` maps a world point to canvas CSS px.
export function shareInInnerFrame(points, toScreen, width, height, inset = VILLAGE_SHOWN_INSET) {
    if (!points?.length || typeof toScreen !== 'function' || !(width > 0) || !(height > 0)) return 0;
    const minX = width * inset;
    const maxX = width * (1 - inset);
    const minY = height * inset;
    const maxY = height * (1 - inset);
    let inside = 0;
    for (const point of points) {
        const screen = toScreen(point.x, point.y);
        if (screen && screen.x >= minX && screen.x <= maxX && screen.y >= minY && screen.y <= maxY) inside += 1;
    }
    return inside / points.length;
}

// W5.2 — true when the frame already shows the village: ≥ 80 % of the live
// bodies' feet stand in its inner 80 %. Ordinary Auto then has nothing to add.
export function frameShowsVillage(points, toScreen, width, height) {
    return shareInInnerFrame(points, toScreen, width, height) >= VILLAGE_SHOWN_SHARE;
}

// 5.1 — the wide composition: every active district in one frame. Districts
// come from the Director's work cohorts, so a district with nobody working is
// never part of the shot.
function ambientWideBox(cohorts, pad = AMBIENT_WIDE_PADDING_PX) {
    const points = [];
    for (const cohort of cohorts || []) {
        if (!validBox(cohort?.box)) continue;
        points.push(
            { x: cohort.box.minX, y: cohort.box.minY },
            { x: cohort.box.maxX, y: cohort.box.maxY },
        );
    }
    return points.length ? worldBoxForPoints(points, pad) : null;
}

// Which districts the wide shot promises. Returning "to the same wide" means
// returning to the saved pose while this key is unchanged.
function ambientWideKey(cohorts) {
    return (cohorts || []).map(cohort => cohort.type).sort().join(',');
}

// Counts, never percentages, and never a fact the snapshot did not carry.
function ambientWideCaption(cohorts) {
    let working = 0;
    let waiting = 0;
    for (const cohort of cohorts || []) {
        working += Number(cohort?.working) || 0;
        waiting += Number(cohort?.waiting) || 0;
    }
    const parts = [`Village · ${working} working`];
    if (waiting > 0) parts.push(`${waiting} waiting`);
    return parts.join(' · ');
}

function ambientCohortCaption(cohort) {
    if (!cohort) return null;
    const parts = [`${cohort.label} · ${Number(cohort.working) || 0} working`];
    if ((Number(cohort.waiting) || 0) > 0) parts.push(`${cohort.waiting} waiting`);
    return parts.join(' · ');
}

export function createAmbientState(epoch, promenade = null) {
    return {
        epoch,
        phase: 'none',
        chapters: 0,
        subjectType: null,
        subjectIds: null,
        shotKey: '',
        caption: null,
        wide: null,
        wideKey: '',
        holdUntil: 0,
        holdExtended: false,
        lastMoveAt: -Infinity,
        settled: true,
        staticFrame: false,
        seenChapters: new Set(),
        promenade,
    };
}

export function extendAmbientHold(state, now) {
    if (!state.holdExtended) {
        state.holdExtended = true;
        state.holdUntil = now + (AMBIENT_HOLD_MAX_MS - AMBIENT_HOLD_MIN_MS);
        return;
    }
    state.holdUntil = now + AMBIENT_HOLD_MIN_MS;
}

// 4.1/4.2 — the bodies of the members standing at the district's building
// (see AMBIENT_COHORT_APRON_TILES), with the building; the building alone
// when none of them is there yet. `ids` are the shot's cohort, published on
// the Ambient state as `subjectIds` once the move starts.
export function cohortSubject(cohort, agentSprites) {
    const ids = new Set(cohort.agentIds || []);
    const center = cohort.center;
    const span = BUILDING_SPAN_TILES.get(cohort.type) ?? 1;
    const radius = (span + AMBIENT_COHORT_APRON_TILES) * TILE_HALF_WIDTH;
    const present = valuesOfAgentSprites(agentSprites).filter((sprite) => {
        if (!ids.has(String(sprite?.agent?.id || ''))) return false;
        if (!Number.isFinite(sprite.x) || !Number.isFinite(sprite.y)) return false;
        const fold = sprite._foldBuildingType || null;
        if (fold) return fold === cohort.type;
        return Boolean(center) && Math.hypot(sprite.x - center.x, sprite.y - center.y) <= radius;
    });
    const box = ambientSubjectBox([...present.map(sprite => ({ x: sprite.x, y: sprite.y })), center]);
    return box ? { box, ids: present.map(sprite => String(sprite.agent.id)).sort() } : null;
}

export function ambientGlideOptions(camera, owner, { paddingPx, composition, letterboxHoldMs = 0, wide = false, bodies = null }) {
    // MB-1 — where the wide and medium shot scales coincide (both z2 on
    // the 2268 × 1350 world of a 2508 × 1398 window) the broadcast had no
    // establishing shot and never zoomed: its wide steps out to the
    // survey (z1 there, the opening's scale), so the tour opens on the
    // whole island and dollies in to its cohorts. Elsewhere it is today's.
    const mediumTier = camera?.shotTier?.('medium') ?? 2;
    const surveyTier = camera?.shotTier?.('survey');
    const plainWide = camera?.shotTier?.('wide') ?? 1;
    const wideTier = plainWide === mediumTier && Number.isFinite(surveyTier) && surveyTier < plainWide
        ? surveyTier
        : plainWide;
    const base = {
        motion: 'ambient',
        paddingPx,
        owner,
        composition,
        letterboxHoldMs,
        letterbox: letterboxHoldMs > 0,
        // Ambient's composition survives a relayout instead of being
        // re-framed to content behind the broadcast's back.
        userAdjustedOnComplete: true,
    };
    // 4.1 — the wide is a fixed shot scale: the active village at
    // `scales.wide` (or the survey, above) from wherever the camera
    // stands. 4.2 — as the
    // establishing shot it keeps landmark crowns and plates whole, never
    // at the expense of a villager (`bodies`) it already shows whole.
    if (wide) return { ...base, maxZoom: wideTier, minZoom: wideTier, keepLandmarks: true, bodies };
    // Leaving the wide for a cohort or chapter is the one ambient zoom: a
    // single step in to `scales.medium` at the end of the pan (8.1).
    // Between cohorts Ambient pans; it does not drum the zoom.
    const tier = camera?.currentZoomTier?.();
    const fromWide = !Number.isFinite(tier) || tier <= wideTier;
    return {
        ...base,
        maxZoom: camera?.shotTier?.('medium') ?? 2,
        minZoom: Math.min(1, camera?.shotTier?.('wide') ?? 1),
        preferPan: true,
        allowZoomIn: fromWide,
        zoomHysteresis: fromWide ? 0 : 1.35,
    };
}

function ambientWideBoxOrAgents(cohorts, agentSprites) {
    const box = ambientWideBox(cohorts);
    if (validBox(box)) return box;
    // No cohort is working: the honest wide is still the live village, and
    // an empty village yields no box at all, so nothing moves.
    const agents = collectLiveAgents(agentSprites);
    return agents.length ? buildFocusBox(null, agents, { includeAll: true }) : null;
}

// Live counts on the shot already on screen. Text only — a caption never
// becomes a reason to move the camera.
function refreshAmbientCaption(state, cohorts) {
    if (state.phase === 'wide') {
        state.caption = { text: ambientWideCaption(cohorts), kind: 'wide' };
        return;
    }
    if (state.phase !== 'cohort') return;
    const cohort = cohorts.find(entry => entry.type === state.subjectType);
    if (cohort) state.caption = { text: ambientCohortCaption(cohort), kind: 'cohort' };
}

// 5.2 — one chapter per real incident identity. Concurrent incidents reach
// this as a single chapter carrying an exact count, so a storm cannot queue
// a parade of shots.
function earnedAmbientChapter(snapshot, state) {
    const chapter = snapshot?.incidentChapter;
    if (!chapter?.id || !validBox(chapter.box)) return null;
    if (state.seenChapters.has(chapter.id)) return null;
    return chapter;
}

// Reduced motion holds exactly one composition: the overview, cut to once,
// with live counts in the caption and no camera move ever after.
function updateAmbientStaticOverview(director, state, cohorts, agentSprites) {
    state.caption = { text: ambientWideCaption(cohorts), kind: 'wide' };
    if (state.staticFrame) return;
    const box = ambientWideBoxOrAgents(cohorts, agentSprites);
    if (!validBox(box)) return;
    // Under reduced motion glideToWorld cuts directly — this is the cut,
    // at the wide shot scale like the moving broadcast's wide.
    const started = director.camera.glideToWorld(box, director._ambientGlideOptions('ambient:wide', {
        paddingPx: AMBIENT_WIDE_PADDING_PX,
        composition: { x: 0.5, y: 0.55 },
        wide: true,
        bodies: collectLiveAgents(agentSprites),
    }));
    if (!started) return;
    state.staticFrame = true;
    state.phase = 'wide';
    state.chapters = 0;
    state.shotKey = `wide:${ambientWideKey(cohorts)}`;
}

function startAmbientWide(director, state, cohorts, agentSprites, now) {
    const camera = director.camera;
    const key = ambientWideKey(cohorts);
    const options = director._ambientGlideOptions('ambient:wide', {
        paddingPx: AMBIENT_WIDE_PADDING_PX,
        composition: { x: 0.5, y: 0.55 },
        wide: true,
        bodies: collectLiveAgents(agentSprites),
    });

    // The same wide, exactly: the saved pose, while the districts and the
    // input epoch it was composed for still stand.
    const canReturn = state.wide
        && state.wideKey === key
        && state.wideEpoch === camera.inputEpoch;
    let started = canReturn && camera.glideToPose(state.wide, {
        owner: 'ambient:wide',
        motion: 'ambient',
    });

    if (!started) {
        const box = ambientWideBoxOrAgents(cohorts, agentSprites);
        if (!validBox(box)) {
            extendAmbientHold(state, now);
            return false;
        }
        if (state.phase === 'wide' && director._isFrameComfortable(box)) {
            extendAmbientHold(state, now);
            return false;
        }
        const pose = director._wouldMoveEnough(box, options);
        if (!pose) {
            state.phase = 'wide';
            state.chapters = 0;
            state.wideKey = key;
            state.wide = camera.capturePose();
            state.wideEpoch = camera.inputEpoch;
            state.caption = { text: ambientWideCaption(cohorts), kind: 'wide' };
            extendAmbientHold(state, now);
            return false;
        }
        started = camera.glideToWorld(box, options, pose);
        if (started) {
            state.wide = null;
            state.wideKey = key;
        }
    }
    if (!started) {
        extendAmbientHold(state, now);
        return false;
    }
    state.phase = 'wide';
    state.chapters = 0;
    state.subjectType = null;
    state.subjectIds = null;
    state.shotKey = `wide:${key}`;
    state.caption = { text: ambientWideCaption(cohorts), kind: 'wide' };
    state.lastMoveAt = now;
    state.settled = false;
    return true;
}

function startAmbientCohort(director, state, cohorts, now, agentSprites = null) {
    // Cohorts arrive busiest-first and every one of them has live work, so
    // the broadcast never travels to an empty building to fill time.
    const candidate = cohorts.find(cohort => cohort.type !== state.subjectType) || null;
    if (!candidate) {
        extendAmbientHold(state, now);
        return false;
    }
    const shotKey = `cohort:${candidate.contextKey}`;
    const options = director._ambientGlideOptions('ambient:cohort', {
        paddingPx: AMBIENT_SUBJECT_PADDING_PX,
        composition: { x: 0.5, y: 0.5 },
    });
    // A comfortable frame, or the same real context as the shot already on
    // screen, is not worth a move.
    if (state.shotKey === shotKey || director._isFrameComfortable(candidate.box)) {
        extendAmbientHold(state, now);
        return false;
    }
    const subjectData = director._cohortSubject(candidate, agentSprites);
    const subject = subjectData?.box || candidate.box;
    const pose = director._wouldMoveEnough(subject, options);
    if (!pose || !director.camera.glideToWorld(subject, options, pose)) {
        extendAmbientHold(state, now);
        return false;
    }
    state.phase = 'cohort';
    state.chapters += 1;
    state.subjectType = candidate.type;
    state.subjectIds = subjectData?.ids || [];
    state.shotKey = shotKey;
    state.caption = { text: ambientCohortCaption(candidate), kind: 'cohort' };
    state.lastMoveAt = now;
    state.settled = false;
    return true;
}

function startAmbientChapter(director, state, chapter, now) {
    const camera = director.camera;
    state.seenChapters.add(chapter.id);
    const caption = { text: chapter.caption, kind: 'chapter', chapterId: chapter.id };

    // Save the return address before leaving it: pose plus input epoch.
    if (!state.wide || state.wideEpoch !== camera.inputEpoch) {
        state.wide = camera.capturePose();
        state.wideEpoch = camera.inputEpoch;
    }

    const options = director._ambientGlideOptions('ambient:chapter', {
        paddingPx: AMBIENT_SUBJECT_PADDING_PX,
        composition: { x: 0.5, y: 0.5 },
        letterboxHoldMs: AMBIENT_CHAPTER_LETTERBOX_MS,
    });
    const subject = ambientSubjectBox([chapter.center]) || chapter.box;
    // Already in frame: the chapter is its caption, not a pointless move.
    const pose = director._isFrameComfortable(chapter.box, { event: true }) ? null : director._wouldMoveEnough(subject, options);
    if (!pose || !camera.glideToWorld(subject, options, pose)) {
        state.caption = caption;
        extendAmbientHold(state, now);
        return false;
    }
    state.phase = 'chapter';
    state.chapters += 1;
    state.subjectType = null;
    state.subjectIds = null;
    state.shotKey = `chapter:${chapter.id}`;
    state.caption = caption;
    state.lastMoveAt = now;
    state.settled = false;
    return true;
}

// 5.1 — the broadcast: a wide shot of the active districts, a patient
// lateral move to the busiest real work cohort, an earned chapter, then a
// return to the same wide. Nothing here rotates on a clock for its own
// sake: every replacement shot has to be a different real subject, and a
// subject that is already comfortably framed is left alone.
export function updateAmbientTour(director, state, now, agentSprites, snapshot) {
    const camera = director.camera;
    const cohorts = (snapshot?.workCohorts || []).filter(cohort => validBox(cohort?.box));

    // Reduced motion: one static overview with the same counts, no moves.
    if (director.motionScale <= 0 || camera._reducedMotion) {
        updateAmbientStaticOverview(director, state, cohorts, agentSprites);
        return;
    }

    if (camera.isDirectorGliding()) {
        state.settled = false;
        return;
    }
    if (!state.settled) {
        state.settled = true;
        state.holdUntil = now + AMBIENT_HOLD_MIN_MS;
        state.holdExtended = false;
        // The wide is the return address; only a wide shot may set it.
        if (state.phase === 'wide') {
            state.wide = camera.capturePose();
            state.wideEpoch = camera.inputEpoch;
        }
        return;
    }

    refreshAmbientCaption(state, cohorts);
    if (now - state.lastMoveAt < AMBIENT_MOVE_GAP_MS) return;

    const chapter = earnedAmbientChapter(snapshot, state);
    if (chapter && state.phase !== 'chapter' && state.chapters < AMBIENT_CHAPTERS_PER_WIDE) {
        if (startAmbientChapter(director, state, chapter, now)) return;
    }
    if (now < state.holdUntil) return;

    if (state.phase === 'none'
        || state.phase === 'chapter'
        || state.chapters >= AMBIENT_CHAPTERS_PER_WIDE
        || !cohorts.length) {
        startAmbientWide(director, state, cohorts, agentSprites, now);
        return;
    }
    startAmbientCohort(director, state, cohorts, now, agentSprites);
}
