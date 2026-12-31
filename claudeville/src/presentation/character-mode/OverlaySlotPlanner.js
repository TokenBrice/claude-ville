import { sceneOptions } from './gpu/GpuSceneOptions.js';
import { isAttentionStatus } from '../../domain/services/StatusResolver.js';
import { AgentStatus } from '../../domain/value-objects/AgentStatus.js';
import { waitAnchor } from '../../domain/services/SignalLedger.js';
import { getReservedRects } from '../shared/ReservedRects.js';
import { SIGNAGE_DISTRICT_ZOOM as ROUTINE_NAME_MIN_ZOOM } from '../shared/DisplaySettings.js';
import {
    LABEL_MAX_SPEAKERS,
    OVERLAY_GRID_CELL,
    OVERLAY_LAYER_ATTENTION,
    OVERLAY_LAYER_PLAQUE,
    OVERLAY_LAYER_THOUGHT,
    OverlayOccupancyGrid,
    solveLabelAuction,
} from './SlotAuction.js';
import { annotationModeForPressure, calculateScenePressure } from './MarkGovernor.js';
import { BANNER_TIER_STYLES } from './ChronicleMonuments.js';
import { tileToWorld } from './Projection.js';
import { attentionKeyAt, attentionScreenRects, layoutAttentionPlates } from './AttentionPlates.js';
import { IDENTITY_LABEL, identityLabelTop, identityLabelWidth, labelFontRevision } from './WorldLabelKit.js';
import {
    THOUGHT_CANDIDATE_COUNT,
    THOUGHT_CANDIDATE_LATERAL,
    THOUGHT_CANDIDATE_SLOT,
    THOUGHT_COMPACT_MAX_TEXT,
    THOUGHT_HEAD,
    THOUGHT_HISTORY_LIMIT,
    THOUGHT_LEADER_TIP,
    THOUGHT_OVERVIEW_CANDIDATE_COUNT,
    THOUGHT_STACK_STEP,
    createThoughtCandidatePool,
    createThoughtColumn,
    layoutThoughtColumn,
    resetThoughtCandidateSlots,
    resolveSpeechDisplay,
    speakerTagFor,
    speakerTagsFor,
    thoughtCandidateCost,
    thoughtLateralShift,
    thoughtLeader,
} from './ThoughtColumn.js';

const AGENT_OVERLAY_GRID_CELL = 96;

// Scene-complexity gates: how many sprites and labels compete for screen area
// is a CSS-space property. They must never read backing pixels — a Retina
// canvas has 4x as many for the same scene, which would strip annotations off
// the world purely because the display is sharp.
const AGENT_RENDER_COMPACT_COUNT = 80;

const AGENT_RENDER_COMPACT_ZOOM = 2.2;

const AGENT_RENDER_COMPACT_CSS_PIXELS = 1_450_000;

const AGENT_RENDER_MINIMAL_COUNT = 96;

const AGENT_RENDER_MINIMAL_CSS_PIXELS = 1_700_000;

// The Canvas fallback draws at most this many action-needed villagers as full
// bodies in a compacted crowd; the rest keep their impostor and T1 beacon. The
// recoloured cell cache holds 511 cells, and one body cycles through about a
// dozen (idle frames, night and weather copies), so 32 bodies fit without
// evicting each other.
const CANVAS_URGENT_BODY_CAP = 32;

const URGENT_BODY_RANK = Object.freeze({
    [AgentStatus.WAITING_ON_USER]: 0,
    [AgentStatus.ERRORED]: 1,
    [AgentStatus.RATE_LIMITED]: 2,
});

// Body LOD for villager sprites (AgentSprite's 28px compact silhouette). Gated
// on population, CSS viewport and backend only; never on frame-to-frame scene
// pressure. On the Canvas fallback a crowd stays compact at every zoom: each
// 1:1 body there costs its own recoloured cells.
function agentBodyRenderMode(count, viewport, zoom, canvasBodies) {
    if (count < 50) return 'full';
    const cssPixels = Math.max(0, (viewport?.width || 0) * (viewport?.height || 0));
    if (count >= AGENT_RENDER_MINIMAL_COUNT && cssPixels >= AGENT_RENDER_MINIMAL_CSS_PIXELS) {
        return 'minimal';
    }
    if (
        count >= AGENT_RENDER_COMPACT_COUNT &&
        (canvasBodies || zoom <= AGENT_RENDER_COMPACT_ZOOM || cssPixels >= AGENT_RENDER_COMPACT_CSS_PIXELS)
    ) {
        return 'compact';
    }
    return 'full';
}

// C5 identity labels (plan 5.2). Selected/hovered/focused agents get the T2
// plate; routine names (T4) are text only, admitted for the top-N most recent
// actors per 200 px screen region at zoom >= 1.6, and dropped — never slotted
// sideways — when they would overlap an admitted label. Action-needed agents
// are named by their T1 attention plate instead. Geometry: WorldLabelKit.
const ROUTINE_NAME_REGION_PX = 200;

const ROUTINE_NAMES_PER_REGION = 3;

const ROUTINE_NAMES_PER_REGION_DETAIL = 6;

const ROUTINE_NAME_DETAIL_ZOOM = 3;

// READ (hold B) shows every verb, so it may stack a label downward instead
// of dropping it.
const READ_MODE_NAME_SLOTS = 3;
const OPERATOR_NAME_EXTRA_SLOTS = 8;

// A tool change this recent wins a routine name slot.
const LABEL_TOOL_CHANGE_MS = 8000;

// Median 1:1 body footprint (plan 2.1: 48–75 texels tall) for the overlay
// pressure estimate in _agentRenderMode.
const AGENT_BODY_AREA_W = 34;

const AGENT_BODY_AREA_H = 62;

// 3.4 — cell size (world px) for the static prop footprint index that keeps
// name-tag de-collision slots from landing on prop art.
const NAME_SLOT_PROP_CELL = 96;

// W3.1/W3.3/W5-C — thought placement (ThoughtColumn.js owns the geometry). A
// committed candidate is kept while it stays free; on the shared layered grid
// a lower-priority thought collision holds up to THOUGHT_RESEARCH_MS (150 ms)
// before re-searching (never overlapping Layer 1 plaques or Layer 2 plates).
const THOUGHT_RESEARCH_MS = 150;

const THOUGHT_RETURN_MS = 2000;

const THOUGHT_EDGE_MARGIN = 8;

// Thought budget: a swarm must not turn the World into a wall of text. At most
// THOUGHT_BUDGET columns are placed per frame, freshest line first; a placed
// column keeps its seat THOUGHT_MIN_SEAT_MS so it can be read before a newer
// line takes it. Only the selected or hovered speaker may overlap; anyone else
// with no free candidate stays silent (its head glyph returns). Older lines are
// drawn only for the focused speaker or while at most THOUGHT_CALM_SPEAKERS
// want a thought.
const THOUGHT_BUDGET = 8;

const THOUGHT_MIN_SEAT_MS = 4000;

const THOUGHT_CALM_SPEAKERS = 4;

// Ranking needs no thread, so only this many top-ranked speakers build one,
// merge and search candidates: the pass stays bounded however large the crowd.
const THOUGHT_SHORTLIST = THOUGHT_BUDGET * 3;

// W3.4 — screen px between an occluding building's crown and the tail tip of
// the thought it lifts there.
const THOUGHT_CROWN_GAP = 4;

const THOUGHT_NO_THREAD = Object.freeze([]);

function rectIntersectionArea(a, b) {
    const w = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
    const h = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
    return w > 0 && h > 0 ? w * h : 0;
}

// How far a plate may step from its feet. Past this it no longer reads as the
// agent's own, and a storm would send the search across the whole viewport.
const IDENTITY_PLATE_MAX_RINGS = 8;

// Start under the feet. A clamped plate near a frame edge may have to sit
// beside the body. Keep the nearest clear alternative if only a previous
// frame's plaque is in its way. The plaque pass can move that board.
function placeIdentityPlate(sprite, rect, zoom, camera, viewport, hitsPrimary, hitsPlaque) {
    if (!hitsPrimary(rect) && !hitsPlaque(rect)) return;
    const point = camera.worldToScreen(rect.x, rect.y);
    const x = rect.x;
    const y = rect.y;
    const w = Math.round(rect.w * zoom);
    const h = Math.round(rect.h * zoom);
    const step = h + 1;
    let bestX = 0;
    let bestY = 0;
    let bestCost = Infinity;
    const consider = (dx, dy) => {
        const cost = Math.abs(dx) + Math.abs(dy) + (dy < 0 ? step : 0);
        if (cost >= bestCost || point.x + dx < 1 || point.y + dy < 1
            || point.x + w + dx > viewport.width - 1 || point.y + h + dy > viewport.height - 1) return;
        rect.x = x + dx / zoom;
        rect.y = y + dy / zoom;
        if (hitsPrimary(rect)) return;
        const score = cost + (hitsPlaque(rect) ? step * 2 : 0);
        if (score >= bestCost) return;
        bestCost = score;
        bestX = dx;
        bestY = dy;
    };
    // A very short name can be narrower than its owner. Search at least
    // one row height per lateral step and expand past the nearest body
    // only when the viewport edge or dock has blocked the local slots. With
    // no clear slot inside the ring limit the plate stays under the feet.
    const stride = Math.max(step, Math.ceil(w / 4));
    const maxRows = Math.floor(viewport.height / step);
    const maxSides = Math.floor(viewport.width / stride);
    const maxRadius = Math.min(maxRows + maxSides, IDENTITY_PLATE_MAX_RINGS);
    for (let radius = 0; radius <= maxRadius && radius * step < bestCost; radius++) {
        for (let side = Math.max(0, radius - maxRows); side <= Math.min(radius, maxSides); side++) {
            const dx = side * stride;
            const dy = (radius - side) * step;
            consider(dx, dy);
            if (dx) consider(-dx, dy);
            if (dy) consider(dx, -dy);
            if (dx && dy) consider(-dx, -dy);
        }
    }
    // AgentSprite applies only labelShiftX/Y to a plate. Keep its diagnostic
    // slot, but never charge the vertical offset twice in hit testing.
    sprite.labelShiftX += bestX;
    sprite.labelShiftY += bestY;
    rect.x = x + bestX / zoom;
    rect.y = y + bestY / zoom;
    rect.slot = Math.abs(bestY) / step;
}

// _agentIdentityRect is relative to the unlifted foot, also used by
// structural diagnostics. Apply the bridge offset once for live placement.
function placedIdentityRect(renderer, sprite, slot = 0, out) {
    const rect = renderer._agentIdentityRect(sprite, slot, out);
    if (sprite._visualAnchorY) rect.y += sprite._visualAnchorY() - sprite.y;
    return rect;
}

function identityWidth(renderer, sprite, plate) {
    const text = agentIdentityText(sprite);
    const ctx = renderer.overlayCtx;
    // The overlay swaps between its context and a tracking wrapper of it.
    const surface = ctx?.canvas || ctx;
    const cached = sprite._identityMeasure;
    if (cached && cached.text === text && cached.plate === plate && cached.surface === surface
        && cached.fontRevision === labelFontRevision) return cached.width;
    const width = identityLabelWidth(text, { plate, ctx });
    sprite._identityMeasure = { text, plate, surface, fontRevision: labelFontRevision, width };
    return width;
}

function identityOrder(a, b) {
    return b._identityPriority - a._identityPriority
        || (a._identityId < b._identityId ? -1 : a._identityId > b._identityId ? 1 : 0);
}

function importantBody(sprite, focusId) {
    const box = sprite._bodyBox;
    if (!box || !(sprite.selected || sprite.hovered || (focusId != null && sprite.agent.id === focusId)
        || isAttentionStatus(sprite.agent.status))) return null;
    return {
        x: sprite.x + box.left, y: (sprite._visualAnchorY?.() ?? sprite.y) + box.top,
        w: box.right - box.left, h: box.bottom - box.top,
    };
}

function urgentBodyOrder(a, b) {
    return URGENT_BODY_RANK[a.agent.status] - URGENT_BODY_RANK[b.agent.status]
        || a._urgentSince - b._urgentSince
        || (String(a.agent.id) < String(b.agent.id) ? -1 : 1);
}

// Marks the action-needed villagers past CANVAS_URGENT_BODY_CAP, so a mass
// error or rate-limit storm keeps its impostors: waits on the operator hold
// the full bodies first, then errors, then limits, longest first. Selected,
// hovered and camera-focused villagers are always full and take no place.
function foldUrgentBodies(sprites, focusId, urgent) {
    urgent.length = 0;
    for (const sprite of sprites) {
        sprite._urgentBodyFolded = false;
        const agent = sprite.agent;
        if (!agent || sprite.selected || sprite.hovered || agent.id === focusId || !isAttentionStatus(agent.status)) continue;
        const since = agent.status === AgentStatus.WAITING_ON_USER && waitAnchor(agent) || Number(agent.statusSince);
        sprite._urgentSince = since > 0 ? since : Number.MAX_SAFE_INTEGER;
        urgent.push(sprite);
    }
    if (urgent.length <= CANVAS_URGENT_BODY_CAP) return;
    urgent.sort(urgentBodyOrder);
    for (let i = CANVAS_URGENT_BODY_CAP; i < urgent.length; i++) urgent[i]._urgentBodyFolded = true;
}

const ROUTINE_REFRESH_MS = 100;

// Called only after live T1 layout and reservations. Store values rather than
// mutable rects or sprite snapshots. A changed obstacle always forces a solve,
// including when a new alert appears at the edge of the screen.
// Only a speaker in view builds its activity thread, as in the live solve.
function routineInputs(host, sprites, viewport, zoom, restZoom, mode, read, theatre, speech, reserved, quiet) {
    const camera = host.camera;
    const key = host._routineInputScratch ||= [];
    key.length = 0;
    key.push(camera.renderOffsetX, camera.renderOffsetY, camera.zoom, zoom, restZoom,
        viewport.width, viewport.height, host.overlayCtx?.canvas?._claudeVilleDpr,
        labelFontRevision, host._propFootprintIndex, host.agentSprites.size,
        mode, host._annotationMode, read, theatre, speech, sprites.length);
    for (const list of [reserved, host.buildingRenderer?.plaqueWorldRects || THOUGHT_NO_THREAD]) {
        key.push(list.length);
        for (const r of list) key.push(r?.left, r?.top, r?.right, r?.bottom);
    }
    key.push(host._attentionWorldRects.length);
    for (const r of host._attentionWorldRects) key.push(r.x, r.y, r.w, r.h);
    const threads = host._routineThreads ||= new Map();
    threads.clear();
    for (const sp of sprites) {
        const agent = sp.agent;
        const box = sp._bodyBox;
        const wants = host._spriteWantsBubble(sp) && (!hasThoughtView(host, viewport) || thoughtSpeakerOnScreen(host, sp, viewport, zoom));
        key.push(sp, agent.id, agent.status, agent.name, agent.displayName, agent.userNamed,
            agent.currentTool, sp._identityPriority, sp.readToolVerb, quiet.has(agent.id),
            sp.gpuWorldEnabled, sp._occludedByWorld, sp._behindBuilding, sp.isArrivalPending?.(),
            sp.x, sp.y, sp._visualAnchorY?.(), sp.identityLabelTopPx?.(zoom),
            box?.left, box?.right, box?.top, box?.bottom, wants);
        if (!wants) continue;
        const head = sp._headTopY?.() ?? sp.y;
        const thread = sp._activityThread?.() || THOUGHT_NO_THREAD;
        threads.set(sp, thread);
        key.push(head, sp._labelTopY?.(head), sp._activitySnapshot?.text, sp._dialogueDisplayUntil,
            sp._shouldUseLongWaitClock?.(), sp.thoughtSpeakerTag?.(), sp.thoughtRepoAccent?.(),
            sp._statusVisual?.()?.color, sp._providerTrimColor?.(), thread.length);
        for (const row of thread) {
            key.push(row.text, row.accent, row.confidence, row.shape, row.badge, row.count);
        }
    }
    return key;
}

// When this solve may next come out differently by time alone: the refresh, or
// the first seat hold to expire. Past its hold a speaker loses its rank to a
// fresher one, which must not wait for the refresh.
function routineDeadline(sprites, now) {
    let until = now + ROUTINE_REFRESH_MS;
    for (const sp of sprites) {
        const expiry = sp._thoughtSeatedAt ? sp._thoughtSeatedAt + THOUGHT_MIN_SEAT_MS : 0;
        if (expiry > now && expiry < until) until = expiry;
    }
    return until;
}

function hasThoughtView(host, viewport) {
    return Boolean(viewport?.width > 0 && viewport?.height > 0 && host.camera?.worldToScreen && host.camera?.screenToWorld);
}

function settledRoutine(host, sprites) {
    const mayFold = host._annotationMode && host._annotationMode !== 'full' && sprites.length > 5;
    let speakers = 0;
    for (const sp of sprites) {
        // T2 plates, moving anchors and roof-lifted thoughts keep their live solve.
        if (sp.selected || sp.hovered || sp.moving || sp._behindBuildingDrawable
            || sp._bubbleBlockedSince || sp._bubbleBetterSince || (mayFold && sp._foldBuildingType)) return false;
        // Keep the existing shortlist bound, even if hundreds of names are still.
        if (sprites.length > THOUGHT_SHORTLIST && host._spriteWantsBubble(sp)
            && ++speakers > THOUGHT_SHORTLIST) return false;
    }
    return true;
}

export const overlaySlotPlanner = {
    // Returns `{ body, annotation }`. Annotation LOD (labels, bubbles, name
    // tags) follows scene pressure as a whole-village policy so viewport
    // culling cannot visibly change label style while the camera pans.
    // Body LOD (the 28px compact silhouette in AgentSprite) is gated on the
    // population/viewport thresholds only: pressure is fed by crowd-cell
    // congestion that steps every time a walker crosses a cell boundary, and
    // letting it drive body size made whole villages flicker to mini size.
    _agentRenderMode(viewport = this._screenViewport(), _visibleSprites = this._snapshotSortedSprites()) {
        // Pressure does not depend on painter order, so the reusable unsorted
        // snapshot preserves the previous semantics without a full sort.
        const sprites = this._snapshotAllSprites();
        const count = sprites.length;
        const zoom = this.camera?.zoom || 1;
        let projectedArea = 0;
        for (const sprite of _visibleSprites) {
            const point = this.camera.worldToScreen(sprite.x, sprite.y);
            if (point.x < -60 * zoom || point.x > viewport.width + 60 * zoom
                || point.y < 0 || point.y > viewport.height + 100 * zoom) continue;
            projectedArea += AGENT_BODY_AREA_W * AGENT_BODY_AREA_H * zoom * zoom;
        }
        const overlayArea = Math.max(count * (zoom >= 3 ? 3900 : 2100), projectedArea);
        const collisions = Number(this._crowdStats?.congestedAgents) || 0;
        const pressure = Math.max(
            calculateScenePressure({ sprites, viewport, zoom, overlayArea, collisions }),
            collisions >= 5 && collisions > count / 2 ? 0.5 : 0,
        );
        const pressureMode = annotationModeForPressure(pressure, this._annotationMode || 'full');
        this._annotationMode = pressureMode;
        // The frame has already handed every visible sprite its backend.
        const canvasBodies = _visibleSprites[0]?.gpuWorldEnabled === false;
        const body = agentBodyRenderMode(count, viewport, zoom, canvasBodies);
        if (canvasBodies && body !== 'full') {
            foldUrgentBodies(
                _visibleSprites,
                this.selectedAgent?.id ?? this.cameraDirector?.attentionFrame?.focusedAgentId,
                this._urgentBodySprites ||= [],
            );
        }
        const annotation = body === 'minimal' || pressureMode === 'minimal'
            ? 'minimal'
            : body === 'compact' || pressureMode === 'compact'
                ? 'compact'
                : 'full';
        return { body, annotation };
    },

    _createRectGrid(cellSize = AGENT_OVERLAY_GRID_CELL) {
        return {
            cellSize,
            generation: 0,
            buckets: new Map(),
            touchedBuckets: [],
            seen: new Set(),
        };
    },

    _beginRectGridFrame(grid) {
        for (const bucket of grid.touchedBuckets) bucket.items.length = 0;
        grid.touchedBuckets.length = 0;
        grid.seen.clear();
        grid.generation++;
        if (grid.generation < 1000000000) return;
        grid.generation = 1;
        grid.buckets.clear();
    },

    _insertRectGridItem(grid, rect, item = rect) {
        if (!grid || !rect) return;
        const size = grid.cellSize;
        const x0 = Math.floor(rect.x / size);
        const x1 = Math.floor((rect.x + rect.w) / size);
        const y0 = Math.floor(rect.y / size);
        const y1 = Math.floor((rect.y + rect.h) / size);
        for (let x = x0; x <= x1; x++) {
            for (let y = y0; y <= y1; y++) {
                const key = (x + 32768) * 65536 + y + 32768;
                let bucket = grid.buckets.get(key);
                if (!bucket) {
                    bucket = { generation: grid.generation, items: [] };
                    grid.buckets.set(key, bucket);
                } else if (bucket.generation !== grid.generation) {
                    bucket.generation = grid.generation;
                    bucket.items.length = 0;
                }
                if (bucket.items.length === 0) grid.touchedBuckets.push(bucket);
                bucket.items.push(item);
            }
        }
    },

    _rectGridHasOverlap(grid, rect, ignored = null) {
        if (!grid || !rect) return false;
        const size = grid.cellSize;
        const x0 = Math.floor(rect.x / size);
        const x1 = Math.floor((rect.x + rect.w) / size);
        const y0 = Math.floor(rect.y / size);
        const y1 = Math.floor((rect.y + rect.h) / size);
        for (let x = x0; x <= x1; x++) {
            for (let y = y0; y <= y1; y++) {
                const bucket = grid.buckets.get((x + 32768) * 65536 + y + 32768);
                if (!bucket || bucket.generation !== grid.generation) continue;
                for (const item of bucket.items) {
                    if (item === ignored) continue;
                    if (this._rectsOverlap(rect, item.rect || item)) return true;
                }
            }
        }
        return false;
    },

    _firstRectGridOverlap(grid, rect) {
        if (!grid || !rect) return null;
        const size = grid.cellSize;
        const x0 = Math.floor(rect.x / size);
        const x1 = Math.floor((rect.x + rect.w) / size);
        const y0 = Math.floor(rect.y / size);
        const y1 = Math.floor((rect.y + rect.h) / size);
        let first = null;
        for (let x = x0; x <= x1; x++) {
            for (let y = y0; y <= y1; y++) {
                const bucket = grid.buckets.get((x + 32768) * 65536 + y + 32768);
                if (!bucket || bucket.generation !== grid.generation) continue;
                for (const item of bucket.items) {
                    // A union may have several entries. Only an earlier
                    // cluster could replace the current match.
                    if (first && item.order >= first.order) continue;
                    if (!this._rectsOverlap(rect, item.rect || item)) continue;
                    first = item;
                    if (first.order === 0) return first;
                }
            }
        }
        return first;
    },

    // W5-C — lazy-initialized shared 96 px OverlayOccupancyGrid & reusable
    // ThoughtColumn candidate pool (zero per-frame allocations).
    _ensureOverlayAuctionPools() {
        if (!this._overlayOccupancyGrid) {
            this._overlayOccupancyGrid = new OverlayOccupancyGrid({ cellSize: OVERLAY_GRID_CELL });
        }
        if (!this._attentionOccupancyGrid) {
            this._attentionOccupancyGrid = new OverlayOccupancyGrid({ cellSize: OVERLAY_GRID_CELL });
        }
        if (!this._thoughtCandidatePool) {
            this._thoughtCandidatePool = createThoughtCandidatePool(LABEL_MAX_SPEAKERS);
        }
        if (!this._labelAuctionStats) {
            this._labelAuctionStats = {
                frames: 0,
                plaques: 0,
                attention: 0,
                speakers: 0,
                placed: 0,
                filtered: 0,
                iterations: 0,
                totalPlaced: 0,
                totalFiltered: 0,
            };
        }
        if (!this._labelAuctionOptions) {
            this._labelAuctionOptions = {
                pad: 2,
                viewport: null,
                reservedRects: null,
                reserveInGrid: true,
                outRects: this._thoughtCandidatePool.rects,
                outStats: this._thoughtCandidatePool.stats,
            };
        }
        return this._overlayPools ||= {
            grid: this._overlayOccupancyGrid,
            attentionGrid: this._attentionOccupancyGrid,
            pool: this._thoughtCandidatePool,
            stats: this._labelAuctionStats,
            auctionOptions: this._labelAuctionOptions,
        };
    },

    getLabelAuctionDiagnostics() {
        const stats = this._labelAuctionStats;
        return stats
            ? { ...stats, gridCellSize: this._overlayOccupancyGrid?.cellSize ?? OVERLAY_GRID_CELL }
            : {
                frames: 0,
                plaques: 0,
                attention: 0,
                speakers: 0,
                placed: 0,
                filtered: 0,
                iterations: 0,
                totalPlaced: 0,
                totalFiltered: 0,
                gridCellSize: OVERLAY_GRID_CELL,
            };
    },

    _assignAgentOverlaySlots(sprites, zoom = this.camera?.zoom || 1, { agentRenderMode = 'full' } = {}) {
        const occ = this._ensureOverlayAuctionPools();
        const sharedGrid = occ.grid;
        const attentionGrid = occ.attentionGrid;
        sharedGrid.beginFrame();
        attentionGrid.beginFrame();

        const nameGrid = this._overlayNameGrid;
        const nameRects = this._overlayNameRects;
        nameRects.length = 0;
        // Action labels retain a cap because they are secondary detail.
        const actionLabelCap = agentRenderMode === 'minimal'
            ? 3
            : agentRenderMode === 'compact'
                ? 4
                : Infinity;
        let actionLabels = 0;
        // Cull before priority sorting or allocating any label geometry. The
        // input is normally already the visible painter snapshot, but keeping
        // this guard here makes the layout contract safe for other callers.
        const viewport = this._screenViewport();
        const prioritized = this._overlayPrioritizedSprites;
        const now = performance.now();
        const focusId = this.selectedAgent?.id || this.cameraDirector?.attentionFrame?.focusedAgentId;
        // Painter order changes on every crossing. Reuse the sorted roster
        // only if membership, priority and id are all unchanged.
        // The bubble shortlist is filled only after identity ordering.
        const visible = this._overlayBubbleSprites;
        let count = 0;
        let dirty = false;
        for (const sprite of sprites || THOUGHT_NO_THREAD) {
            if (!sprite.agent || !this._agentVisibleOnScreen(sprite, viewport)) continue;
            this._noteLabelToolChange(sprite, now);
            const priority = focusId != null && sprite.agent.id === focusId ? 1100 : this._agentLabelPriority(sprite, now);
            const id = String(sprite.agent.id);
            if (prioritized[sprite._identityRank] !== sprite || sprite._identityPriority !== priority
                || sprite._identityId !== id) dirty = true;
            sprite._identityPriority = priority;
            sprite._identityId = id;
            visible[count++] = sprite;
        }
        visible.length = count;
        if (dirty || count !== prioritized.length) {
            for (let i = 0; i < count; i++) prioritized[i] = visible[i];
            prioritized.length = count;
            prioritized.sort(identityOrder);
            for (let i = 0; i < count; i++) prioritized[i]._identityRank = i;
        }
        // A direct scan is faster for small visible sets. Above that, the grid
        // bounds each query to spatial neighbours instead of the full crowd.
        const useSpatialGrid = prioritized.length > 32;
        this._beginRectGridFrame(nameGrid);
        if (useSpatialGrid) this._overlayBodyGrid ||= this._createRectGrid(48);
        if (this._overlayBodyGrid) this._beginRectGridFrame(this._overlayBodyGrid);
        let attentionTag = 0;
        const reserve = (rect) => {
            if (useSpatialGrid) {
                this._insertRectGridItem(nameGrid, rect);
            } else {
                nameRects.push(rect);
            }
            if (rect && rect.w > 0 && rect.h > 0) {
                sharedGrid.reserve(rect.x, rect.y, rect.x + rect.w, rect.y + rect.h, OVERLAY_LAYER_ATTENTION, attentionTag++);
            }
        };
        const hitsPrimary = rect => useSpatialGrid
            ? this._rectGridHasOverlap(nameGrid, rect)
            : rectListHasOverlap(this, nameRects, rect);
        const hitsPlaque = rect => sharedGrid.overlapsMaxLayer(
            rect.x, rect.y, rect.x + rect.w, rect.y + rect.h, OVERLAY_LAYER_PLAQUE, 0);

        // Layer 1 (OVERLAY_LAYER_PLAQUE): reserve visible painted building plaques
        // in both the screen-space attention grid and the shared world-space overlay grid.
        const plaqueAvoid = this._plaqueAvoidScreenRects || (this._plaqueAvoidScreenRects = []);
        let plaqueCount = 0;
        if (this.buildingRenderer?.plaqueWorldRects?.length) {
            const hasProj = typeof this.camera?.worldToScreen === 'function';
            for (let i = 0; i < this.buildingRenderer.plaqueWorldRects.length; i++) {
                const worldRect = this.buildingRenderer.plaqueWorldRects[i];
                if (!worldRect) continue;
                sharedGrid.reserve(
                    worldRect.left,
                    worldRect.top,
                    worldRect.right,
                    worldRect.bottom,
                    OVERLAY_LAYER_PLAQUE,
                    plaqueCount,
                );
                if (hasProj) {
                    const topLeft = this.camera.worldToScreen(worldRect.left, worldRect.top);
                    const bottomRight = this.camera.worldToScreen(worldRect.right, worldRect.bottom);
                    const screenPlaque = plaqueAvoid[plaqueCount] ||= {};
                    screenPlaque.left = topLeft.x;
                    screenPlaque.top = topLeft.y;
                    screenPlaque.right = bottomRight.x;
                    screenPlaque.bottom = bottomRight.y;
                    attentionGrid.reserve(
                        screenPlaque.left,
                        screenPlaque.top,
                        screenPlaque.right,
                        screenPlaque.bottom,
                        OVERLAY_LAYER_PLAQUE,
                        plaqueCount,
                    );
                }
                plaqueCount++;
            }
        }
        plaqueAvoid.length = this.camera?.worldToScreen ? plaqueCount : 0;
        occ.stats.plaques = plaqueCount;

        // Let T1 choose a clear slot over the live poses too. The bell
        // remains mounted at the exact head anchor in AttentionPlates.
        for (const sprite of prioritized) {
            const body = importantBody(sprite, focusId);
            if (!body) continue;
            reserve(body);
            const a = this.camera.worldToScreen(body.x, body.y);
            const b = this.camera.worldToScreen(body.x + body.w, body.y + body.h);
            attentionGrid.reserve(a.x, a.y, b.x, b.y, OVERLAY_LAYER_ATTENTION, attentionTag);
        }

        // Layer 2 (OVERLAY_LAYER_ATTENTION): attention plates laid out first from
        // live status against the shared occupancy grid; every other label yields to them.
        const readMode = this.getReadMode();
        const effectiveTheatre = Boolean(this.theatreMode && !readMode);
        const lens = this.inspectionGlass?.getCenter();
        const reserved = getReservedRects();
        this._attentionLayout = layoutAttentionPlates(this.overlayCtx, {
            // Every agent, not the visible snapshot: off-view action-needed
            // agents get an edge plate instead of vanishing (T1 truth).
            sprites: this.agentSprites.values(),
            camera: this.camera,
            viewport,
            // V8 — chrome over the world (the World dock) is occluded screen.
            reserved,
            avoid: plaqueAvoid,
            occupancyGrid: attentionGrid,
            state: this._attentionState || (this._attentionState = {}),
            dwellNow: now,
            hoveredAgentId: this._hoveredAgentSprite?.agent.id,
            hoveredAttentionKey: this._hoverPoint ? attentionKeyAt(this._attentionLayout, this._hoverPoint.x, this._hoverPoint.y, this.inspectionGlass) : null,
            selectedAgentId: this.selectedAgent?.id,
            attentionHold: Boolean(this.cameraDirector?.attentionFrame?.hold && !this.cameraDirector.attentionFrame.hold.done),
            readMode,
            theatreMode: effectiveTheatre,
            glassScreen: lens ? { cx: lens.x, cy: lens.y } : null,
            // Ages default to the shared 1 Hz tick (`elapsedTickNow`), so a
            // plate and the card beside it always print the same second.
        });
        const attentionWorldRects = this._attentionWorldRects;
        attentionWorldRects.length = 0;
        for (const rect of attentionScreenRects(this._attentionLayout)) {
            const worldRect = this._screenRectToWorld(rect);
            if (!worldRect) continue;
            attentionWorldRects.push(worldRect);
            reserve(worldRect);
            this.markGovernor.reserve(worldRect, 'primary', 'attention');
        }
        occ.stats.attention = attentionWorldRects.length;
        // S4/S5 — building ledgers and assay furniture give way to T1.
        if (this.buildingRenderer) this.buildingRenderer.attentionWorldRects = attentionWorldRects;

        // Deduplicate & cap active Harbor/Chronicle milestone banners (e.g.
        // Home Waters, Keel Laid) at 2 simultaneous so multi-repo bursts never stack 4-6
        // deep over the harbor or world labels, and reserve visible banner rects
        // in the shared world occupancy grid so thoughts never draw over them.
        const activeBanners = this._reconcileChronicleBanners(Date.now());
        if (activeBanners?.length && typeof this.camera?.worldToScreen === 'function' && viewport?.width > 0) {
            const bannerNow = Date.now();
            const edgeMargin = 8;
            const bgH = 18;
            for (let i = 0; i < activeBanners.length; i++) {
                const banner = activeBanners[i];
                if (!banner || Number(banner.expiresAt || 0) <= bannerNow) continue;
                const pos = tileToWorld(banner.tileX, banner.tileY);
                const anchor = this.camera.worldToScreen(pos.x, pos.y);
                // The banner's own lift (ChronicleMonuments' tier styles),
                // never a copy that drifts from it.
                const lift = (BANNER_TIER_STYLES[banner.tier] || BANNER_TIER_STYLES.maiden).lift;
                const bgW = String(banner.text || '').length * 8 + 16;
                const maxLeft = Math.max(edgeMargin, viewport.width - edgeMargin - bgW);
                const maxTop = Math.max(edgeMargin, viewport.height - edgeMargin - bgH);
                const left = Math.max(edgeMargin, Math.min(maxLeft, Math.round(anchor.x - bgW / 2)));
                const top = Math.max(edgeMargin, Math.min(maxTop, Math.round(anchor.y + lift - bgH)));
                const worldRect = this._screenRectToWorld({ left, top, right: left + bgW, bottom: top + bgH });
                if (worldRect && worldRect.w > 0 && worldRect.h > 0) {
                    reserve(worldRect);
                }
            }
        }

        // A finished lead's own full plate already names it; a group plate or a
        // chip does not.
        const quietlyNamed = new Set();
        for (const plate of this._attentionLayout.plates) {
            if (plate.quiet && !plate.compact && plate.members === 1) quietlyNamed.add(plate.ids[0]);
        }
        for (const tab of this._attentionLayout.tallies) {
            const rect = this._screenRectToWorld(tab.rect);
            if (rect) reserve(rect);
        }
        for (const box of reserved) {
            const rect = this._screenRectToWorld(box);
            if (rect) reserve(rect);
        }
        const restZoom = this.restZoom ?? zoom;
        const speech = this.getSpeechDisplay();
        const speechPlan = resolveSpeechDisplay(restZoom, readMode, effectiveTheatre, speech);
        this._speechDisplayPlan = speechPlan;
        let inputs = null;
        const previous = this._routineSlotMemo;
        // Without bubbles the solve builds one speaker's thread for the caption
        // and no geometry: cheaper than any key over the whole roster.
        if (sceneOptions.labelMemo && speechPlan.drawBubbles && focusId == null && !this._hoveredAgentSprite && !lens
            && !activeBanners?.length && !this._attentionLayout.tallies.length
            && this.camera.motionState?.().settled !== false && settledRoutine(this, prioritized)) {
            inputs = routineInputs(this, prioritized, viewport, zoom, restZoom, agentRenderMode,
                readMode, effectiveTheatre, speech, reserved, quietlyNamed);
            if (previous && now >= previous.at && now < previous.until
                && inputs.length === previous.key.length && inputs.every((v, i) => v === previous.key[i])) {
                // Column paint consumes the thread. Feed the freshly aged rows
                // back to both the scribe and the painter, retaining only slots.
                for (const [sp, thread] of this._routineThreads) sp._statusThread = thread;
                this._routineThreads.clear();
                return;
            }
        }
        this._routineSlotMemo = null;
        const routineZoom = restZoom >= ROUTINE_NAME_MIN_ZOOM;
        const perRegion = restZoom >= ROUTINE_NAME_DETAIL_ZOOM ? ROUTINE_NAMES_PER_REGION_DETAIL
            : agentRenderMode === 'minimal' ? 1 : agentRenderMode === 'compact' ? 2 : ROUTINE_NAMES_PER_REGION;
        const bubbleSprites = this._overlayBubbleSprites;
        bubbleSprites.length = 0;
        const slotStep = IDENTITY_LABEL.slotStep / zoom;
        const regionCounts = this._overlayRegionCounts;
        regionCounts.clear();
        for (const sprite of prioritized) {
            const attention = isAttentionStatus(sprite.agent.status);
            const focused = sprite.selected || sprite.agent.id === focusId;
            const primary = focused || attention;
            const plateNamed = attention || quietlyNamed.has(sprite.agent.id);
            sprite.theatreMode = effectiveTheatre;
            sprite._thoughtBubblesDrawn = speechPlan.drawBubbles;
            sprite.decisionFocusMuted = Boolean(focusId && sprite.agent.id !== focusId);
            sprite.decisionFocusRoutine = sprite.decisionFocusMuted && !primary;
            sprite.readVerb = readMode && !primary ? sprite.readToolVerb || 'OTHER' : null;

            sprite.overlaySlot = null;
            sprite.nameTagSlot = null;
            sprite.labelPlate = false;
            sprite.labelShiftX = 0;
            sprite.labelShiftY = 0;
            sprite.gpuActionOverlay = false;
            sprite.labelAlpha = 1;
            sprite.foldedIntoBuilding = false;
            sprite.plateOffFrame = false;
            if (sprite.decisionFocusMuted) clearThoughtPlacement(sprite);
            else bubbleSprites.push(sprite);

            // T2 — selected, camera-focused and hovered agents wear the plate.
            // A hovered agent under its own T1 plate is already named.
            if (focused || (sprite.hovered && !plateNamed)) {
                sprite.labelPlate = true;
                sprite.overlaySlot = 0;
                sprite.nameTagSlot = 0;
                sprite.gpuActionOverlay = true;
                // S13 — clamped inside the canvas while the body is in view;
                // no plate at all once the body has left the frame.
                if (!clampIdentityPlate(this, sprite, viewport, zoom)) {
                    sprite.plateOffFrame = true;
                    sprite.overlaySlot = null;
                    sprite.nameTagSlot = null;
                    continue;
                }
                const t2Rect = placedIdentityRect(this, sprite, 0, sprite._slotRect ||= {});
                placeIdentityPlate(sprite, t2Rect, zoom, this.camera, viewport, hitsPrimary, hitsPlaque);
                sprite.overlaySlot = t2Rect.slot;
                sprite.nameTagSlot = t2Rect.slot;
                reserve(t2Rect);
                continue;
            }
            // T1 owns the identity of every agent it names.
            if (plateNamed || effectiveTheatre) continue;
            // A name the operator gave the session (Claude Code `/rename`)
            // always shows: past decision focus, the zoom gate, the region
            // cap and the crowd fold, offset rather than dropped on overlap.
            const userNamed = sprite.agent.userNamed === true;
            if (sprite.decisionFocusRoutine && !userNamed) {
                sprite.labelAlpha = 0;
                continue;
            }
            // W-F16 — a body hidden behind a building, gate or wall carries no
            // routine name or action marks on the occluder's face.
            if (sprite._occludedByWorld || sprite._behindBuilding) {
                sprite.labelAlpha = 0;
                continue;
            }
            if (sprite.agent?.currentTool && actionLabels < actionLabelCap) {
                sprite.gpuActionOverlay = true;
                actionLabels++;
            }
            // T4 — routine names: top-N per screen region at z >= 1.6 (every
            // name while READ is held), dropped rather than offset.
            let regionKey = null;
            if (!readMode && !userNamed) {
                if (!routineZoom) continue;
                const point = this.camera.worldToScreen(sprite.x, sprite.y);
                regionKey = Math.floor(point.x / ROUTINE_NAME_REGION_PX) * 65536 + Math.floor(point.y / ROUTINE_NAME_REGION_PX);
                if ((regionCounts.get(regionKey) || 0) >= perRegion) continue;
            }
            // Skip walk-in checks and all geometry once a routine region is full.
            if (sprite.isArrivalPending?.()) continue;
            const slotCap = readMode || userNamed ? READ_MODE_NAME_SLOTS : 1;
            let slot = 0;
            const rect = placedIdentityRect(this, sprite, slot, sprite._slotRect ||= {});
            const homeY = rect.y;
            // 3.4 — Canvas bodies paint names in depth order, so a label under
            // a prop's front band would be covered; the resident overlay is not.
            const propCheck = !sprite.gpuWorldEnabled;
            // Plan 2.5 — a routine name never crosses another body: if it
            // would, it is dropped (identity stays one hover away).
            while (slot < slotCap && (hitsPrimary(rect) || (plaqueCount && hitsPlaque(rect))
                || nameRectHitsOtherBody(this, rect, sprite, prioritized)
                || (propCheck && nameSlotRectHitsProp(this, rect, sprite.y)))) {
                slot++;
                rect.y = homeY + slot * slotStep;
            }
            if (slot >= slotCap) {
                if (!userNamed) continue;
                // Operator names survive crowded floors. Prefer covering a
                // prop to crossing a live incident or the selected plate.
                for (slot = 0; slot <= OPERATOR_NAME_EXTRA_SLOTS; slot++) {
                    rect.y = homeY + slot * slotStep;
                    if (!hitsPrimary(rect)) break;
                }
                if (slot > OPERATOR_NAME_EXTRA_SLOTS) {
                    slot = 0;
                    rect.y = homeY;
                }
            }
            sprite.overlaySlot = slot;
            rect.slot = slot;
            reserve(rect);
            if (regionKey !== null) regionCounts.set(regionKey, (regionCounts.get(regionKey) || 0) + 1);
        }

        // Layer 3 (OVERLAY_LAYER_THOUGHT): solve ThoughtColumn placement over
        // the shared 96 px occupancy grid via deterministic ε-auction.
        this._assignAgentBubbleSlots(
            bubbleSprites,
            zoom,
            undefined,
            sharedGrid,
            now,
            {
                overviewCompact: Boolean(speechPlan.drawBubbles && speechPlan.overviewCompact),
                speechPlan,
                density: readMode ? 'full' : agentRenderMode,
                hitsPrimary,
            },
        );
        if (inputs) {
            this._routineThreads.clear();
            this._routineInputScratch = previous?.key || [];
            this._routineSlotMemo = { at: now, until: routineDeadline(prioritized, now), key: inputs };
        }
    },

    _screenRectToWorld(rect) {
        const camera = this.camera;
        if (!camera?.screenToWorld || !rect) return null;
        const topLeft = camera.screenToWorld(rect.left, rect.top);
        const bottomRight = camera.screenToWorld(rect.right, rect.bottom);
        return { x: topLeft.x, y: topLeft.y, w: bottomRight.x - topLeft.x, h: bottomRight.y - topLeft.y };
    },

    // W5-C / W3.1 — shared-grid ThoughtColumn ε-auction placement.
    // Reserves Layer 1 static plaques + Layer 2 attention plates in the shared
    // 96 px OverlayOccupancyGrid, then solves Layer 3 thoughts (<= 24 speakers x
    // 30 candidates) via `SlotAuction.solveLabelAuction` with sticky prior -2
    // bonus, boundsViolation * 1000, 150ms lower-priority-only hold, and zero
    // per-frame heap allocations.
    _assignAgentBubbleSlots(
        sprites,
        zoom = this.camera?.zoom || 1,
        _reservedLabels,
        grid,
        now = performance.now(),
        options = null,
    ) {
        if (!(grid instanceof OverlayOccupancyGrid)) throw new TypeError('Thought placement requires an OverlayOccupancyGrid');
        const occ = this._ensureOverlayAuctionPools();
        const pool = occ.pool;
        const speechPlan = options?.speechPlan
            ?? (this._speechDisplay !== undefined
                ? resolveSpeechDisplay(
                    this.restZoom ?? zoom,
                    this.getReadMode?.() ?? false,
                    Boolean(this.theatreMode && !(this.getReadMode?.())),
                    this._speechDisplay,
                )
                : this._speechDisplayPlan ?? null);
        if (speechPlan) this._speechDisplayPlan = speechPlan;
        const overviewCompact = options?.overviewCompact !== undefined
            ? Boolean(options.overviewCompact)
            : Boolean(speechPlan?.drawBubbles && speechPlan?.overviewCompact);
        const s = 1 / (zoom || 1);
        const pad = Number.isFinite(options?.pad)
            ? options.pad
            : (overviewCompact ? Math.max(2, Math.round(4 * s)) : 2);
        const defaultBudget = overviewCompact
            ? (zoom <= 0.75 ? 3 : zoom < 1.6 ? 5 : THOUGHT_BUDGET)
            : THOUGHT_BUDGET;
        const dense = options?.density === 'minimal' || options?.density === 'compact';
        const densityBudget = options?.density === 'minimal' ? 3 : dense ? 5 : THOUGHT_BUDGET;
        const budget = Number.isInteger(options?.budget)
            ? Math.max(0, Math.min(LABEL_MAX_SPEAKERS, options.budget))
            : Math.min(defaultBudget, densityBudget);
        const shortlistLimit = Math.max(THOUGHT_SHORTLIST, budget);
        const candidateLimit = overviewCompact ? THOUGHT_OVERVIEW_CANDIDATE_COUNT : THOUGHT_CANDIDATE_COUNT;
        const headMaxText = overviewCompact ? THOUGHT_COMPACT_MAX_TEXT : THOUGHT_HEAD.maxText;
        const viewport = typeof this._screenViewport === 'function' ? this._screenViewport() : null;
        const hasView = hasThoughtView(this, viewport);

        const order = this._overlayBubbleOrder || (this._overlayBubbleOrder = []);
        order.length = 0;
        const frame = this._thoughtFrame = (this._thoughtFrame || 0) + 1;
        for (const sprite of sprites || []) {
            if (!sprite?.agent) continue;
            if (speechPlan) sprite._thoughtBubblesDrawn = speechPlan.drawBubbles;
            sprite._thoughtFrame = frame;
            if (this._spriteWantsBubble(sprite) && (!hasView || thoughtSpeakerOnScreen(this, sprite, viewport, zoom))) order.push(sprite);
            else clearThoughtPlacement(sprite);
        }
        // Focus, long waits, then a column inside its seat hold, then the
        // freshest line; the id breaks ties so the order cannot flicker.
        for (const sprite of order) {
            sprite._thoughtRank = sprite.selected ? 3 : sprite.hovered ? 2
                : sprite._shouldUseLongWaitClock?.() ? 1.5
                : (sprite._thoughtSeatedAt && now - sprite._thoughtSeatedAt < THOUGHT_MIN_SEAT_MS ? 1 : 0);
        }
        order.sort((a, b) => {
            const delta = b._thoughtRank - a._thoughtRank;
            if (delta !== 0) return delta;
            const fresh = (b._dialogueDisplayUntil || 0) - (a._dialogueDisplayUntil || 0);
            if (fresh !== 0) return fresh;
            return String(a.agent.id) < String(b.agent.id) ? -1 : 1;
        });

        // Fast path when thought bubbles are hidden (wide overview scribe mode,
        // Theatre mode, or Spoken mode) and InspectionGlass is inactive: no
        // above-agent bubble columns are painted or exported to hit rects, so
        // bypass full 24x30 ε-auction placement and prepare only the single
        // highest-priority scribe speaker needed for the SPOKEN caption + pip.
        // Fall through to the full path if close-zoom crowd name-folding still
        // needs cluster detection on visible routine names.
        if (speechPlan?.drawBubbles === false && !this.inspectionGlass?.isActive?.()) {
            let hasFoldableRoutineNames = false;
            if (
                this._annotationMode
                && this._annotationMode !== 'full'
                && (this.restZoom ?? zoom) >= ROUTINE_NAME_MIN_ZOOM
                && !this.theatreMode
            ) {
                for (let i = 0; i < order.length; i++) {
                    const sp = order[i];
                    if (sp.overlaySlot != null && !sp.selected && !sp.hovered && !sp.agent?.userNamed) {
                        hasFoldableRoutineNames = true;
                        break;
                    }
                }
            }
            if (!hasFoldableRoutineNames) {
                let scribe = null;
                if (speechPlan.useScribe !== false) {
                    for (let i = 0; i < order.length; i++) {
                        const sp = order[i];
                        if (sp._shouldUseLongWaitClock?.()) continue;
                        const thread = this._routineThreads?.get(sp) ?? sp._activityThread?.() ?? THOUGHT_NO_THREAD;
                        if (!thread?.length || !thread[0]?.text) continue;
                        sp._statusThread = thread;
                        sp._statusClock = false;
                        sp._thoughtAnchorX = sp.x;
                        sp.bubbleOccluded = Boolean((sp._occludedByWorld || sp._behindBuilding) && !sp.selected);
                        if (!sp.bubbleOccluded || !thoughtOccluderBase(this, sp, s)) {
                            sp.bubbleBaseY = typeof sp._headTopY === 'function'
                                ? (typeof sp._labelTopY === 'function' ? sp._labelTopY(sp._headTopY()) : sp._headTopY())
                                : sp.y;
                            sp.bubbleAnchorDy = THOUGHT_LEADER_TIP;
                        }
                        sp.bubbleSlot = 0;
                        sp.bubbleLateral = 0;
                        sp.bubbleClampX = 0;
                        sp._bubbleClamped = false;
                        sp.bubbleMergedCount = 1;
                        sp.bubbleMergedInto = null;
                        sp._thoughtFiltered = false;
                        if (!sp._thoughtSeatedAt) sp._thoughtSeatedAt = now;
                        scribe = sp;
                        break;
                    }
                }
                for (let i = 0; i < order.length; i++) {
                    if (order[i] !== scribe) clearThoughtPlacement(order[i]);
                }
                const stats = occ.stats;
                stats.frames++;
                stats.speakers = order.length;
                stats.placed = scribe ? 1 : 0;
                stats.filtered = 0;
                stats.iterations = 0;
                stats.totalPlaced += stats.placed;
                const seated = this._thoughtSeated || (this._thoughtSeated = []);
                for (const sp of seated) {
                    if (sp._thoughtFrame !== frame) clearThoughtPlacement(sp);
                }
                seated.length = 0;
                if (scribe) seated.push(scribe);
                return;
            }
        }

        let viewWorld = null;
        let reservedWorld = null;
        if (hasView) {
            const topLeft = this.camera.screenToWorld(THOUGHT_EDGE_MARGIN, THOUGHT_EDGE_MARGIN);
            const bottomRight = this.camera.screenToWorld(viewport.width - THOUGHT_EDGE_MARGIN, viewport.height - THOUGHT_EDGE_MARGIN);
            viewWorld = this._thoughtViewWorld || (this._thoughtViewWorld = { left: 0, top: 0, right: 0, bottom: 0 });
            viewWorld.left = topLeft.x;
            viewWorld.top = topLeft.y;
            viewWorld.right = bottomRight.x;
            viewWorld.bottom = bottomRight.y;
            const reserved = getReservedRects();
            if (reserved?.length) {
                reservedWorld = this._thoughtReservedWorld || (this._thoughtReservedWorld = []);
                reservedWorld.length = 0;
                for (const rect of reserved) {
                    const worldRect = this._screenRectToWorld(rect);
                    if (worldRect && worldRect.w > 0 && worldRect.h > 0) reservedWorld.push(worldRect);
                }
            }
        }

        const calm = order.length <= THOUGHT_CALM_SPEAKERS;
        let prepared = 0;
        for (const sprite of order) {
            sprite._thoughtHistoryLimit = overviewCompact || dense
                ? (sprite._thoughtRank >= 2 ? THOUGHT_HISTORY_LIMIT : 0)
                : (calm || sprite._thoughtRank >= 2 ? THOUGHT_HISTORY_LIMIT : 0);
            sprite._thoughtHeadMaxText = dense && sprite._thoughtRank < 2 ? THOUGHT_COMPACT_MAX_TEXT : headMaxText;
            if (prepared < shortlistLimit && this._prepareThought(sprite, s)) {
                order[prepared++] = sprite;
                continue;
            }
            clearThoughtPlacement(sprite);
            if (prepared >= shortlistLimit) sprite._thoughtFiltered = true;
        }
        order.length = prepared;

        const baseRects = this._overlayBubbleBaseRects || (this._overlayBubbleBaseRects = []);
        baseRects.length = 0;
        for (const sprite of order) {
            const rects = this._thoughtCandidateRects(sprite, 0, s);
            const home = rects.home;
            home.x = rects.body.x;
            home.y = rects.body.y;
            home.w = rects.body.w;
            home.h = rects.body.h;
            baseRects.push(home);
        }

        // W3.7 — merge before placement, so a member folded into an identical
        // ×N thought reserves nothing.
        if (this._overlayClusterGrid) {
            this._mergeIdenticalClusterBubbles(order, baseRects);
        }

        // Select cohort (all focused + up to `budget` non-focused unmerged speakers)
        // and honor the 150ms hold ONLY when blocked by a strictly lower-priority
        // thought (never overlapping Layer 1 plaques or Layer 2 attention/names).
        const cohortSprites = this._auctionCohortSprites || (this._auctionCohortSprites = []);
        const overflowSprites = this._auctionOverflowSprites || (this._auctionOverflowSprites = []);
        cohortSprites.length = 0;
        overflowSprites.length = 0;

        let placedCount = 0;
        let nonFocusedAdmitted = 0;

        const commitPlacement = (sprite, chosen, chosenClampX, committed, wasClamped, reserveBody = true, priorityTag = 0) => {
            if (chosen !== committed || (chosenClampX !== 0) !== wasClamped) {
                sprite._bubbleBlockedSince = 0;
                sprite._bubbleBetterSince = 0;
            }
            sprite._bubbleCandidate = chosen;
            sprite._bubbleClamped = chosenClampX !== 0;
            sprite.bubbleClampX = chosenClampX;
            const rects = this._thoughtCandidateRects(sprite, chosen, s, chosenClampX);
            if (reserveBody) {
                grid.reserve(rects.body.x, rects.body.y, rects.body.x + rects.body.w, rects.body.y + rects.body.h, OVERLAY_LAYER_THOUGHT, priorityTag);
            }
            if (rects.leader) {
                grid.reserve(rects.v.x, rects.v.y, rects.v.x + rects.v.w, rects.v.y + rects.v.h, OVERLAY_LAYER_THOUGHT, priorityTag);
            }
            if (rects.horizontal) {
                grid.reserve(rects.h.x, rects.h.y, rects.h.x + rects.h.w, rects.h.y + rects.h.h, OVERLAY_LAYER_THOUGHT, priorityTag);
            }
            sprite.bubbleSlot = THOUGHT_CANDIDATE_SLOT[chosen];
            sprite.bubbleLateral = THOUGHT_CANDIDATE_LATERAL[chosen] * (sprite._thoughtSide || 1);
            if (!sprite._thoughtSeatedAt) sprite._thoughtSeatedAt = now;
            placedCount++;
        };

        const rectsOverlapGrid = (rects) => {
            if (grid.overlaps(rects.body.x, rects.body.y, rects.body.x + rects.body.w, rects.body.y + rects.body.h, pad)) {
                return true;
            }
            if (rects.leader && grid.overlaps(rects.v.x, rects.v.y, rects.v.x + rects.v.w, rects.v.y + rects.v.h, pad)) {
                return true;
            }
            return rects.horizontal && grid.overlaps(rects.h.x, rects.h.y, rects.h.x + rects.h.w, rects.h.y + rects.h.h, pad);
        };

        const rectsOverlapHardOrHigher = (rects, spPriority) => {
            if (grid.overlapsHardOrPriority(rects.body.x, rects.body.y, rects.body.x + rects.body.w, rects.body.y + rects.body.h, spPriority, pad)) {
                return true;
            }
            if (rects.leader && grid.overlapsHardOrPriority(rects.v.x, rects.v.y, rects.v.x + rects.v.w, rects.v.y + rects.v.h, spPriority, pad)) {
                return true;
            }
            return rects.horizontal && grid.overlapsHardOrPriority(rects.h.x, rects.h.y, rects.h.x + rects.h.w, rects.h.y + rects.h.h, spPriority, pad);
        };

        for (let i = 0; i < order.length; i++) {
            const sprite = order[i];
            if (sprite.bubbleMergedInto) {
                sprite.bubbleSlot = null;
                sprite.bubbleLateral = 0;
                sprite.bubbleClampX = 0;
                sprite._bubbleClamped = false;
                sprite._bubbleCandidate = null;
                continue;
            }
            if (sprite.bubbleMergedCount > 1) layoutThoughtColumns(sprite);
            const focused = sprite._thoughtRank >= 2;
            if (!focused && nonFocusedAdmitted >= budget) {
                overflowSprites.push(sprite);
                continue;
            }

            const stickyKey = (sprite.selected ? 1 : 0) | (sprite.bubbleOccluded ? 2 : 0) | (overviewCompact ? 4 : 0);
            if (sprite._bubbleStickyKey !== stickyKey || (sprite._bubbleCandidate != null && sprite._bubbleCandidate >= candidateLimit)) {
                sprite._bubbleStickyKey = stickyKey;
                sprite._bubbleCandidate = null;
                sprite._bubbleClamped = false;
            }

            const spPriority = (sprite._thoughtRank || 0) * 10000;
            const committed = sprite._bubbleCandidate ?? null;
            const wasClamped = Boolean(sprite._bubbleClamped);
            if (committed !== null) {
                const committedClampX = wasClamped && viewWorld ? thoughtClampX(this, sprite, committed, s, viewWorld) : 0;
                const committedRects = this._thoughtCandidateRects(sprite, committed, s, committedClampX);
                const outOfBounds = thoughtBoundsViolationArea(this, committedRects.body, viewWorld, reservedWorld) > 0;
                const blockedByHardOrHigher = rectsOverlapHardOrHigher(committedRects, spPriority);
                if (!outOfBounds && !blockedByHardOrHigher && rectsOverlapGrid(committedRects)) {
                    if (!sprite._bubbleBlockedSince) sprite._bubbleBlockedSince = now;
                    if (now - sprite._bubbleBlockedSince < THOUGHT_RESEARCH_MS) {
                        commitPlacement(sprite, committed, committedClampX, committed, wasClamped, true, spPriority);
                        if (!focused) nonFocusedAdmitted++;
                        continue;
                    }
                } else if (!outOfBounds) {
                    sprite._bubbleBlockedSince = 0;
                }
            }

            if (cohortSprites.length < LABEL_MAX_SPEAKERS) {
                cohortSprites.push(sprite);
                if (!focused) nonFocusedAdmitted++;
            } else {
                overflowSprites.push(sprite);
            }
        }

        // Solve Layer 3 ThoughtColumn placement via deterministic ε-auction.
        let auctionIterations = 0;
        let filteredCount = 0;
        if (cohortSprites.length > 0) {
            const activeSpeakers = pool.activeSpeakers;
            activeSpeakers.length = 0;

            for (let i = 0; i < cohortSprites.length; i++) {
                const sprite = cohortSprites[i];
                const spDesc = pool.descriptors[i];
                resetThoughtCandidateSlots(spDesc);
                const committed = sprite._bubbleCandidate ?? null;
                const wasClamped = Boolean(sprite._bubbleClamped);
                let holdForReturn = false;
                if (committed !== null && !sprite._bubbleBlockedSince && (wasClamped || committed > 0)) {
                    const returnLimit = wasClamped ? candidateLimit : Math.min(committed, candidateLimit);
                    let betterFree = false;
                    for (let c = 0; c < returnLimit; c++) {
                        const r = this._thoughtCandidateRects(sprite, c, s, 0);
                        if (!rectsOverlapGrid(r) && thoughtBoundsViolationArea(this, r.body, viewWorld, reservedWorld) === 0) {
                            betterFree = true;
                            break;
                        }
                    }
                    if (!betterFree) {
                        sprite._bubbleBetterSince = 0;
                        holdForReturn = true;
                    } else if (!sprite._bubbleBetterSince) {
                        sprite._bubbleBetterSince = now;
                        holdForReturn = true;
                    } else if (now - sprite._bubbleBetterSince < THOUGHT_RETURN_MS) {
                        holdForReturn = true;
                    }
                }

                spDesc.id = String(sprite.agent.id);
                // Tier-based priority: strictly higher tiers (selected > hovered >
                // seated > normal) can never be evicted by lower tiers, while
                // equal-tier peers bid cooperatively in the ε-auction to pack cleanly.
                spDesc.priority = (sprite._thoughtRank || 0) * 10000;
                spDesc.priorCandidate = committed !== null && !sprite._bubbleBlockedSince ? committed : -1;

                const side = sprite._thoughtSide || 1;
                for (let c = 0; c < candidateLimit; c++) {
                    let clampX = 0;
                    let rects = this._thoughtCandidateRects(sprite, c, s, 0);
                    if (viewWorld) {
                        const body = rects.body;
                        const neededClamp = body.x >= viewWorld.left && body.x + body.w <= viewWorld.right
                            ? 0 : thoughtClampX(this, sprite, c, s, viewWorld);
                        if (neededClamp !== 0) {
                            clampX = neededClamp;
                            rects = this._thoughtCandidateRects(sprite, c, s, clampX);
                        }
                    }
                    spDesc._clampX[c] = clampX;

                    const cand = spDesc.candidates[c];
                    cand.left = rects.body.x;
                    cand.top = rects.body.y;
                    cand.right = rects.body.x + rects.body.w;
                    cand.bottom = rects.body.y + rects.body.h;

                    const slot = THOUGHT_CANDIDATE_SLOT[c];
                    const lateral = THOUGHT_CANDIDATE_LATERAL[c] * side;
                    let cost = thoughtCandidateCost(c, lateral, slot);
                    if (clampX !== 0) cost += 12;
                    if (holdForReturn && c === committed) cost = -0.5;
                    if (
                        (rects.leader && grid.overlaps(rects.v.x, rects.v.y, rects.v.x + rects.v.w, rects.v.y + rects.v.h, pad))
                        || (rects.horizontal && grid.overlaps(rects.h.x, rects.h.y, rects.h.x + rects.h.w, rects.h.y + rects.h.h, pad))
                    ) {
                        cost = 1e6;
                    }
                    cand.cost = cost;
                }
                for (let c = candidateLimit; c < THOUGHT_CANDIDATE_COUNT; c++) {
                    spDesc.candidates[c] = null;
                }
                activeSpeakers.push(spDesc);
            }

            const auctionOptions = occ.auctionOptions;
            auctionOptions.pad = pad;
            auctionOptions.viewport = viewWorld;
            auctionOptions.reservedRects = reservedWorld;
            auctionOptions.reserveInGrid = true;
            auctionOptions.outRects = pool.rects;
            auctionOptions.outStats = pool.stats;

            solveLabelAuction(grid, activeSpeakers, pool.assignments, auctionOptions);
            auctionIterations = pool.stats.iterations;

            for (let i = 0; i < cohortSprites.length; i++) {
                const sprite = cohortSprites[i];
                const spDesc = pool.descriptors[i];
                const committed = sprite._bubbleCandidate ?? null;
                const wasClamped = Boolean(sprite._bubbleClamped);
                const focused = sprite._thoughtRank >= 2;
                let chosen = pool.assignments[i];
                let chosenClampX = chosen >= 0 ? spDesc._clampX[chosen] : 0;

                if (chosen >= 0) {
                    // `solveLabelAuction` already reserved `rects.body` in `grid`.
                    commitPlacement(sprite, chosen, chosenClampX, committed, wasClamped, false, spDesc.priority);
                    continue;
                }

                if (focused) {
                    // Focus may borrow a previous plaque's space but must leave
                    // live bells, identities and their bodies clear.
                    let leastScore = Infinity;
                    let least = -1;
                    let leastClampX = 0;
                    for (let c = 0; c < candidateLimit; c++) {
                        const cx = spDesc._clampX[c];
                        const r = this._thoughtCandidateRects(sprite, c, s, cx);
                        const hits = options?.hitsPrimary;
                        if (hits && (hits(r.body) || (r.leader && hits(r.v)) || (r.horizontal && hits(r.h)))) continue;
                        const score = grid.overlapArea(r.body.x, r.body.y, r.body.x + r.body.w, r.body.y + r.body.h, 0)
                            + (r.leader ? grid.overlapArea(r.v.x, r.v.y, r.v.x + r.v.w, r.v.y + r.v.h, 0) : 0)
                            + (r.horizontal ? grid.overlapArea(r.h.x, r.h.y, r.h.x + r.h.w, r.h.y + r.h.h, 0) : 0)
                            + thoughtBoundsViolationArea(this, r.body, viewWorld, reservedWorld) * 1000;
                        if (score < leastScore) {
                            leastScore = score;
                            least = c;
                            leastClampX = cx;
                        }
                    }
                    if (least >= 0) {
                        commitPlacement(sprite, least, leastClampX, committed, wasClamped, true, spDesc.priority);
                        continue;
                    }
                }

                clearThoughtPlacement(sprite);
                sprite._thoughtFiltered = true;
                filteredCount++;
            }
        }

        // Backfill any unused budget slots from overflow sprites when cohort speakers
        // were completely blocked, else mark overflow speakers filtered cleanly.
        for (let i = 0; i < overflowSprites.length; i++) {
            const sprite = overflowSprites[i];
            if (placedCount < budget) {
                let found = -1;
                let foundClampX = 0;
                for (let c = 0; c < candidateLimit; c++) {
                    const r = this._thoughtCandidateRects(sprite, c, s, 0);
                    if (!rectsOverlapGrid(r) && thoughtBoundsViolationArea(this, r.body, viewWorld, reservedWorld) === 0) {
                        found = c;
                        break;
                    }
                }
                if (found < 0 && viewWorld) {
                    for (let c = 0; c < candidateLimit; c++) {
                        const cx = thoughtClampX(this, sprite, c, s, viewWorld);
                        if (cx === 0) continue;
                        const r = this._thoughtCandidateRects(sprite, c, s, cx);
                        if (!rectsOverlapGrid(r) && thoughtBoundsViolationArea(this, r.body, viewWorld, reservedWorld) === 0) {
                            found = c;
                            foundClampX = cx;
                            break;
                        }
                    }
                }
                if (found >= 0) {
                    commitPlacement(sprite, found, foundClampX, sprite._bubbleCandidate ?? null, Boolean(sprite._bubbleClamped), true);
                    continue;
                }
            }
            clearThoughtPlacement(sprite);
            sprite._thoughtFiltered = true;
            filteredCount++;
        }

        const stats = occ.stats;
        stats.frames++;
        stats.speakers = order.length;
        stats.placed = placedCount;
        stats.filtered = filteredCount;
        stats.iterations = auctionIterations;
        stats.totalPlaced += placedCount;
        stats.totalFiltered += filteredCount;

        // A speaker that left the visible set drops its placement and seat
        // instead of carrying them stale until it returns.
        const seated = this._thoughtSeated || (this._thoughtSeated = []);
        for (const sprite of seated) {
            if (sprite._thoughtFrame !== frame) clearThoughtPlacement(sprite);
        }
        seated.length = 0;
        for (const sprite of order) {
            if (sprite.bubbleSlot != null) seated.push(sprite);
        }
    },

    // Builds the sprite's thread and columns for this frame; false = no thought.
    _prepareThought(sprite, s) {
        sprite.bubbleMergedCount = 1;
        sprite.bubbleMergedInto = null;
        sprite._thoughtFiltered = false;
        if (!this._spriteWantsBubble(sprite)) return false;
        const thread = this._routineThreads?.get(sprite) ?? sprite._activityThread?.() ?? THOUGHT_NO_THREAD;
        const clock = Boolean(sprite._shouldUseLongWaitClock?.());
        if (!thread.length && !clock) return false;
        // The painter consumes this thread, so it is built once per frame.
        sprite._statusThread = thread;
        sprite._statusClock = clock;
        if (!sprite._thoughtRects) {
            sprite._thoughtRects = {
                body: { x: 0, y: 0, w: 0, h: 0 },
                v: { x: 0, y: 0, w: 0, h: 0 },
                h: { x: 0, y: 0, w: 0, h: 0 },
                home: { x: 0, y: 0, w: 0, h: 0 },
                leader: false,
                horizontal: false,
            };
        }
        if (sprite._thoughtSideFor !== sprite.agent.id) {
            const id = String(sprite.agent.id);
            let hash = 0;
            for (let i = 0; i < id.length; i++) hash = (hash * 31 + id.charCodeAt(i)) | 0;
            sprite._thoughtSideFor = sprite.agent.id;
            sprite._thoughtSide = (hash & 1) ? 1 : -1;
        }
        layoutThoughtColumns(sprite);
        sprite._thoughtAnchorX = sprite.x;
        sprite.bubbleOccluded = Boolean((sprite._occludedByWorld || sprite._behindBuilding) && !sprite.selected);
        if (sprite.bubbleOccluded && thoughtOccluderBase(this, sprite, s)) return true;
        sprite.bubbleBaseY = typeof sprite._headTopY === 'function'
            ? (typeof sprite._labelTopY === 'function' ? sprite._labelTopY(sprite._headTopY()) : sprite._headTopY())
            : sprite.y;
        sprite.bubbleAnchorDy = THOUGHT_LEADER_TIP;
        return true;
    },

    // EF-4 — the speaker tag a displaced head carries, told apart across the
    // live roster (ThoughtColumn.speakerTagsFor). The names are re-read at
    // most once a second and the table rebuilt only when one came, went or
    // changed, so a tag holds while the roster holds.
    _speakerTagFor(name) {
        const now = Date.now();
        const table = this._speakerTags || (this._speakerTags = { checkedAt: -Infinity, signature: null, tags: new Map() });
        if (!(now - table.checkedAt < 1000)) {
            table.checkedAt = now;
            const names = [];
            for (const sprite of this.agentSprites.values()) names.push(sprite.agent?.name || sprite.agent?.displayName || '');
            const signature = names.join('\n');
            if (signature !== table.signature) {
                table.signature = signature;
                table.tags = speakerTagsFor(names);
            }
        }
        return table.tags.get(name) ?? speakerTagFor(name);
    },

    // World rects of candidate `index`: the column body, plus the leader's
    // vertical and horizontal runs (each three px wide with their outline).
    _thoughtCandidateRects(sprite, index, s, clampX = 0) {
        const lateral = THOUGHT_CANDIDATE_LATERAL[index] * (sprite._thoughtSide || 1);
        const slot = THOUGHT_CANDIDATE_SLOT[index];
        const occluded = sprite.bubbleOccluded === true;
        const column = lateral !== 0 || clampX !== 0 || occluded ? sprite._thoughtColumnTagged : sprite._thoughtColumn;
        const shiftX = thoughtLateralShift(column, lateral) + clampX;
        const slotShift = -slot * THOUGHT_STACK_STEP;
        const anchorX = sprite._thoughtAnchorX;
        const baseY = sprite.bubbleBaseY;
        const rects = sprite._thoughtRects;
        const body = rects.body;
        body.x = anchorX + (shiftX + column.left) * s;
        body.y = baseY + (slotShift + column.top) * s;
        body.w = column.width * s;
        body.h = column.height * s;
        rects.leader = lateral !== 0 || clampX !== 0 || slot !== 0 || occluded;
        rects.horizontal = false;
        if (!rects.leader) return rects;
        const geo = thoughtLeader(this._thoughtLeaderScratch || (this._thoughtLeaderScratch = {}), column, shiftX, slotShift, sprite.bubbleAnchorDy);
        const v = rects.v;
        v.x = anchorX + (geo.x - 1) * s;
        v.y = baseY + Math.min(geo.fromY, geo.toY) * s;
        v.w = 3 * s;
        v.h = (Math.abs(geo.toY - geo.fromY) + 1) * s;
        if (geo.x !== 0) {
            const h = rects.h;
            rects.horizontal = true;
            h.x = anchorX + (Math.min(geo.x, 0) - 1) * s;
            h.y = baseY + (geo.toY - 1) * s;
            h.w = (Math.abs(geo.x) + 3) * s;
            h.h = 3 * s;
        }
        return rects;
    },

    // 3.8 — identical-bubble merge. Within one bubble-slot cluster (sprites
    // whose slot-0 bubble rects transitively overlap), agents showing the
    // identical head line collapse into the deterministic-first sprite's
    // bubble, which draws an inline gold ×N (AgentSprite._drawThoughtHead); the others skip
    // their own. Merges never cross cluster boundaries and the representative
    // comes from the stable `order` sort, so membership cannot flicker. Slot
    // assignment above is left untouched: merged members keep their slots, so
    // unmerged neighbours never reshuffle frame to frame.
    _mergeIdenticalClusterBubbles(order, baseRects, useSpatialGrid = true) {
        const clusters = this._overlayBubbleClusters;
        const clusterGrid = this._overlayClusterGrid;
        this._beginRectGridFrame(clusterGrid);
        let clusterCount = 0;
        for (let i = 0; i < order.length; i++) {
            const sprite = order[i];
            if (sprite.selected) continue; // selected agents never merge
            const rect = baseRects[i];
            let cluster = useSpatialGrid ? this._firstRectGridOverlap(clusterGrid, rect) : null;
            if (!useSpatialGrid) {
                for (let clusterIndex = 0; clusterIndex < clusterCount; clusterIndex++) {
                    const candidate = clusters[clusterIndex];
                    if (!this._rectsOverlap(rect, candidate.rect)) continue;
                    cluster = candidate;
                    break;
                }
            }
            if (!cluster) {
                cluster = clusters[clusterCount] || {
                    rect: { x: 0, y: 0, w: 0, h: 0 },
                    members: [],
                    order: 0,
                };
                clusters[clusterCount] = cluster;
                cluster.order = clusterCount;
                cluster.rect.x = rect.x;
                cluster.rect.y = rect.y;
                cluster.rect.w = rect.w;
                cluster.rect.h = rect.h;
                cluster.members.length = 0;
                clusterCount++;
            } else {
                // Union rect so transitively-overlapping sprites join one cluster.
                const x1 = Math.max(cluster.rect.x + cluster.rect.w, rect.x + rect.w);
                const y1 = Math.max(cluster.rect.y + cluster.rect.h, rect.y + rect.h);
                cluster.rect.x = Math.min(cluster.rect.x, rect.x);
                cluster.rect.y = Math.min(cluster.rect.y, rect.y);
                cluster.rect.w = x1 - cluster.rect.x;
                cluster.rect.h = y1 - cluster.rect.y;
            }
            cluster.members.push(sprite);
            // A union can enter new cells. Old bucket references are harmless;
            // overlap is always rechecked against the current union rect.
            if (useSpatialGrid) this._insertRectGridItem(clusterGrid, cluster.rect, cluster);
        }
        for (let i = clusterCount; i < this._overlayBubbleClusterCount; i++) {
            clusters[i].members.length = 0;
        }
        this._overlayBubbleClusterCount = clusterCount;
        const groups = this._overlayBubbleGroups;
        for (let clusterIndex = 0; clusterIndex < clusterCount; clusterIndex++) {
            const cluster = clusters[clusterIndex];
            if (cluster.members.length < 2) continue;
            groups.clear();
            for (const sprite of cluster.members) {
                const key = this._bubbleMergeKey(sprite);
                if (!key) continue;
                const representative = groups.get(key);
                if (!representative) {
                    groups.set(key, sprite);
                    continue;
                }
                representative.bubbleMergedCount++;
                sprite.bubbleMergedInto = representative;
            }
            this._foldRoutineClusterNames(cluster);
        }
        groups.clear();
    },

    // F5 — under annotation pressure, a slot-0 crowd delegates routine
    // identities to the occupancy chip on the building they are visiting.
    // Primary and recent agents remain named; selection/hover therefore also
    // expands an individual immediately. Calm (`full`) scenes keep every name.
    _foldRoutineClusterNames(cluster) {
        if (!this._annotationMode || this._annotationMode === 'full' || cluster.members.length <= 5) return;
        for (const sprite of cluster.members) {
            if (!isRoutineFoldCandidate(this, sprite)) continue;
            const buildingType = sprite._foldBuildingType;
            if (!buildingType) continue;
            let building = null;
            for (const candidate of this.buildingRenderer?.buildings || []) {
                if (candidate.type !== buildingType) continue;
                building = candidate;
                break;
            }
            const occupancy = building
                ? this.buildingRenderer?._buildingOccupancyInfo?.(building)
                : null;
            if (!occupancy || occupancy.count <= 0) continue;
            sprite.foldedIntoBuilding = true;
            sprite.overlaySlot = null;
            sprite.nameTagSlot = null;
            // Canvas labels are invoked from AgentSprite even without a slot;
            // zero alpha suppresses that fallback. The GPU overlay admits
            // routine labels only when a slot survives.
            sprite.labelAlpha = 0;
        }
    },

    // W3.7 — merge identity is everything the column will draw: every row's
    // text, accent, confidence, shape and provenance badge, plus the
    // attribution (repo chip accent, speaker tag) and whether the column is
    // lifted over a roof. Two speakers whose older lines differ never merge,
    // so no thread is lost. The long-wait clock has no ×N path and never merges.
    _bubbleMergeKey(sprite) {
        if (sprite._statusClock) return null;
        const thread = sprite._statusThread;
        if (!thread?.length) return null;
        const fallback = sprite._statusVisual?.()?.color || '';
        const trim = sprite._providerTrimColor?.() || '';
        let key = `${sprite.thoughtRepoAccent?.() || ''}|${sprite.thoughtSpeakerTag?.() || ''}|${sprite.bubbleOccluded ? 1 : 0}`;
        const rows = Math.min(thread.length, (sprite._thoughtHistoryLimit ?? THOUGHT_HISTORY_LIMIT) + 1);
        for (let i = 0; i < rows; i++) {
            const entry = thread[i];
            const accent = entry.accent || (i === 0 ? fallback : trim);
            key += `|${entry.text}|${accent}|${entry.confidence ?? ''}|${entry.shape || ''}|${entry.badge || ''}`;
        }
        return key;
    },

    _spriteWantsBubble(sprite) {
        if (!sprite || sprite.chatting) return false;
        if (sprite.isArrivalPending?.()) return false;
        // T1 — an action-needed agent's head space belongs to its beacon and
        // attention plate; the Activity Panel carries its words.
        if (isAttentionStatus(sprite.agent?.status)) return false;
        // A silent villager draws nothing, so it must not reserve a slot and
        // push a speaking neighbour into a higher one. Reads the snapshot the
        // sprite already computed rather than rebuilding its activity thread.
        const hasSpeech = sprite._activitySnapshot?.text
            && (!sprite._activityBubbleVisible || sprite._activityBubbleVisible());
        if (!hasSpeech && !sprite._shouldUseLongWaitClock?.()) return false;
        return true;
    },

    // Routine-name admission order: a recent tool change or a fresh arrival
    // earns the slot first, then ordinary work, then everyone else.
    _agentLabelPriority(sprite, now = performance.now()) {
        if (sprite.selected) return 1000;
        if (sprite.hovered) return 950;
        // Operator-named sessions claim their name space before routine ones.
        if (sprite.agent?.userNamed) return 900;
        if (sprite._shouldUseLongWaitClock?.()) return 800;
        const status = sprite.agent?.status;
        const age = now - (sprite.addedAt || 0);
        const recentSpawn = age >= 0 && age < 12000;
        const toolAge = now - (sprite._labelToolChangedAt || -Infinity);
        const recentTool = toolAge >= 0 && toolAge < LABEL_TOOL_CHANGE_MS;
        if (status === AgentStatus.WORKING && (recentSpawn || recentTool)) return 760;
        if (recentSpawn || recentTool) return 620;
        if (status === AgentStatus.WORKING) return 520;
        if (status === AgentStatus.WAITING) return 360;
        return 120;
    },

    _noteLabelToolChange(sprite, now = performance.now()) {
        const tool = sprite.agent?.currentTool || '';
        if (sprite._labelToolKey === tool) return;
        // The first observation is not a change: an agent that was already
        // mid-tool when it came into view has no claim on "recent".
        if (sprite._labelToolKey !== undefined && tool) sprite._labelToolChangedAt = now;
        sprite._labelToolKey = tool;
    },

    // Every drawn identity label (T2 plate or T4 name), in world units, so the
    // building plaques step aside from them — and, one frame on, the ledgers
    // and landmark chits drawn in the depth pass (S12).
    _collectAgentLabelHitRects(sprites) {
        const out = this._agentLabelHitRects;
        out.length = 0;
        const drawBubbles = this._speechDisplayPlan?.drawBubbles !== false;
        const focusId = this.selectedAgent?.id || this.cameraDirector?.attentionFrame?.focusedAgentId;
        for (const sprite of sprites) {
            if (!sprite.agent) continue;
            if (sprite.overlaySlot != null) out.push(placedIdentityRect(this, sprite, sprite.overlaySlot || 0));
            if (drawBubbles && sprite.bubbleSlot != null && !sprite.bubbleMergedInto && sprite._thoughtRects?.body?.w > 0) {
                out.push(sprite._thoughtRects.body);
            }
            // VQ-14 — a T1 body is as hard an obstacle as its plate: a plaque
            // steps aside (or stands down) rather than cover the pose the
            // plate points at (the HARBOR plaque over the Pharos lookout).
            const body = importantBody(sprite, focusId);
            if (body) out.push(body);
        }
        for (const rect of this._attentionWorldRects) out.push(rect);
        if (this.buildingRenderer) this.buildingRenderer.identityWorldRects = out;
        return out;
    },

    // World rect of the T2 plate or T4 name under the feet (screen-fixed
    // pixels divided back into the world), matching AgentSprite's paint.
    _agentIdentityRect(sprite, slot = 0, out = {}) {
        const zoom = this.camera?.zoom || 1;
        const s = 1 / zoom;
        const plate = Boolean(sprite.labelPlate);
        const width = identityWidth(this, sprite, plate);
        const height = plate ? IDENTITY_LABEL.plateHeight : IDENTITY_LABEL.textHeight;
        const labelTop = typeof sprite.identityLabelTopPx === 'function'
            ? sprite.identityLabelTopPx(zoom)
            : identityLabelTop(zoom);
        const shiftX = plate ? Math.round(sprite.labelShiftX || 0) : 0;
        const top = labelTop + (plate ? Math.round(sprite.labelShiftY || 0) : slot * IDENTITY_LABEL.slotStep);
        const pad = 2;
        out.x = sprite.x + (shiftX - Math.round(width / 2) - pad) * s;
        out.y = sprite.y + (top - pad) * s;
        out.w = (width + pad * 2) * s;
        out.h = (height + pad * 2) * s;
        out.slot = slot;
        return out;
    },

    // 3.4 — coarse world-space index over static prop footprints (trees,
    // boulders, district props), keyed by NAME_SLOT_PROP_CELL cells. Built once
    // at init: props never move, so the name-tag slot clamp pays only a few
    // cell lookups per candidate rect instead of scanning every prop per frame.
    // A prop's "footprint" here is its occlusion FRONT band (splitY..bottom):
    // the only part that can draw over an agent's name tag. Full bounds would
    // blanket whole districts (wall segments span hundreds of world px).
    _buildPropFootprintIndex(props) {
        const index = new Map();
        for (const prop of props || []) {
            const bounds = prop?.bounds;
            if (!bounds) continue;
            const bandTop = Number.isFinite(bounds.splitY) ? bounds.splitY : bounds.bottom - 14;
            const rect = {
                x: prop.x + bounds.left,
                y: prop.y + bandTop,
                w: bounds.right - bounds.left,
                h: bounds.bottom - bandTop,
                // Occlusion front parts sort at prop.y; only props in front of
                // the agent can cover its tag (see nameSlotRectHitsProp).
                baseY: prop.y,
            };
            if (rect.w <= 0 || rect.h <= 0) continue;
            const x0 = Math.floor(rect.x / NAME_SLOT_PROP_CELL);
            const x1 = Math.floor((rect.x + rect.w) / NAME_SLOT_PROP_CELL);
            const y0 = Math.floor(rect.y / NAME_SLOT_PROP_CELL);
            const y1 = Math.floor((rect.y + rect.h) / NAME_SLOT_PROP_CELL);
            for (let cx = x0; cx <= x1; cx++) {
                for (let cy = y0; cy <= y1; cy++) {
                    const key = `${cx},${cy}`;
                    let bucket = index.get(key);
                    if (!bucket) {
                        bucket = [];
                        index.set(key, bucket);
                    }
                    bucket.push(rect);
                }
            }
        }
        return index;
    },

    _rectsOverlap(a, b) {
        return a.x < b.x + b.w
            && a.x + a.w > b.x
            && a.y < b.y + b.h
            && a.y + a.h > b.y;
    },
};

function rectListHasOverlap(renderer, items, rect) {
    for (const item of items) {
        if (renderer._rectsOverlap(rect, item.rect || item)) return true;
    }
    return false;
}

function layoutThoughtColumns(sprite) {
    const thread = sprite._statusThread || THOUGHT_NO_THREAD;
    const clock = sprite._statusClock === true;
    const chip = !clock && Boolean(sprite.thoughtRepoAccent?.());
    const tagLength = clock ? 0 : (sprite.thoughtSpeakerTag?.() || '').length;
    const merged = sprite.bubbleMergedCount || 1;
    const history = sprite._thoughtHistoryLimit ?? THOUGHT_HISTORY_LIMIT;
    const maxText = sprite._thoughtHeadMaxText ?? THOUGHT_HEAD.maxText;
    sprite._thoughtColumn = layoutThoughtColumn(sprite._thoughtColumn || createThoughtColumn(), thread, clock, chip, 0, merged, history, maxText);
    sprite._thoughtColumnTagged = layoutThoughtColumn(sprite._thoughtColumnTagged || createThoughtColumn(), thread, clock, chip, tagLength, merged, history, maxText);
}

function clearThoughtPlacement(sprite) {
    sprite.bubbleSlot = null;
    sprite.bubbleLateral = 0;
    sprite.bubbleClampX = 0;
    sprite._bubbleClamped = false;
    sprite.bubbleOccluded = false;
    sprite.bubbleMergedCount = 1;
    sprite.bubbleMergedInto = null;
    sprite._bubbleCandidate = null;
    sprite._bubbleBlockedSince = 0;
    sprite._bubbleBetterSince = 0;
    sprite._thoughtSeatedAt = 0;
    sprite._thoughtFiltered = false;
}

// Speakers wholly outside the visible canvas skip thought slots so they
// never burn THOUGHT_BUDGET or draw off-screen clipped bubbles.
function thoughtSpeakerOnScreen(renderer, sprite, viewport, zoom) {
    const point = renderer.camera.worldToScreen(sprite.x, sprite.y);
    const box = sprite._bodyBox;
    const bodyLeft = point.x + (box ? box.left : -12) * zoom;
    const bodyRight = point.x + (box ? box.right : 12) * zoom;
    const bodyTop = point.y + (box ? box.top : -48) * zoom;
    const bodyBottom = point.y + (box ? box.bottom : 0) * zoom;
    return bodyRight > 0 && bodyLeft < viewport.width && bodyBottom > 0 && bodyTop < viewport.height;
}

// W3.4 — the base and leader landing for a speaker the depth pass hid
// behind a split building: the tail tip sits THOUGHT_CROWN_GAP px above the
// building's highest opaque row and the leader lands on the roofline in the
// speaker's own column. False when the building's mask is unknown.
function thoughtOccluderBase(renderer, sprite, s) {
    const drawable = sprite._behindBuildingDrawable;
    const id = drawable?.entry?.id;
    const assets = renderer.assets;
    if (!id || !assets?.getDims) return false;
    const crowns = renderer._thoughtCrowns || (renderer._thoughtCrowns = new Map());
    let crown = crowns.get(id);
    if (!crown) {
        const dims = assets.getDims(id);
        const mask = assets.getMask?.(id);
        if (!dims || !mask) return false;
        const first = mask.indexOf(1);
        crown = { w: dims.w, h: dims.h, mask, firstRow: first >= 0 ? Math.floor(first / dims.w) : 0 };
        crowns.set(id, crown);
    }
    const [ax, ay] = assets.getAnchor(id);
    const left = drawable.wx - ax;
    const top = drawable.wy - ay;
    const column = Math.max(0, Math.min(crown.w - 1, Math.round(sprite.x - left)));
    let roof = crown.firstRow;
    for (let row = crown.firstRow; row < crown.h; row++) {
        if (crown.mask[row * crown.w + column]) {
            roof = row;
            break;
        }
    }
    sprite.bubbleBaseY = top + crown.firstRow - (THOUGHT_CROWN_GAP + THOUGHT_LEADER_TIP) * s;
    sprite.bubbleAnchorDy = Math.round((top + roof - sprite.bubbleBaseY) / s);
    return true;
}

// Horizontal screen-px shift required to keep candidate `index` inside
// `[viewWorld.left, viewWorld.right]`, or 0 when it already fits.
function thoughtClampX(renderer, sprite, index, s, viewWorld) {
    if (!viewWorld) return 0;
    const unclamped = renderer._thoughtCandidateRects(sprite, index, s, 0).body;
    if (unclamped.x >= viewWorld.left && unclamped.x + unclamped.w <= viewWorld.right) return 0;
    const lateral = THOUGHT_CANDIDATE_LATERAL[index] * (sprite._thoughtSide || 1);
    const column = sprite._thoughtColumnTagged;
    const baseLeft = sprite._thoughtAnchorX + (thoughtLateralShift(column, lateral) + column.left) * s;
    const width = column.width * s;
    if (baseLeft < viewWorld.left) return Math.ceil((viewWorld.left - baseLeft) / s);
    if (baseLeft + width > viewWorld.right) {
        const targetLeft = Math.max(viewWorld.left, viewWorld.right - width);
        return Math.floor((targetLeft - baseLeft) / s);
    }
    return 0;
}

// World area of `body` that falls outside `viewWorld` or overlaps any
// reserved chrome rect (`getReservedRects()`). Zero means fully in bounds
// and clear of chrome.
function thoughtBoundsViolationArea(renderer, body, viewWorld, reservedWorld) {
    let penalty = 0;
    if (viewWorld) {
        const viewRect = renderer._thoughtViewRectScratch || (renderer._thoughtViewRectScratch = { x: 0, y: 0, w: 0, h: 0 });
        viewRect.x = viewWorld.left;
        viewRect.y = viewWorld.top;
        viewRect.w = Math.max(0, viewWorld.right - viewWorld.left);
        viewRect.h = Math.max(0, viewWorld.bottom - viewWorld.top);
        const inside = rectIntersectionArea(body, viewRect);
        const total = Math.max(0, body.w * body.h);
        if (inside < total) penalty += total - inside;
    }
    if (reservedWorld?.length) {
        for (const chrome of reservedWorld) penalty += rectIntersectionArea(body, chrome);
    }
    return penalty;
}

function isRoutineFoldCandidate(renderer, sprite) {
    if (!sprite || sprite.selected || sprite.hovered || sprite.agent?.userNamed) return false;
    if (isAttentionStatus(sprite.agent?.status)) return false;
    const spawnAge = performance.now() - (sprite.addedAt || 0);
    // A burst must not grant twelve seconds of overlapping names to the whole crowd.
    if (renderer.agentSprites.size < 24 && spawnAge >= 0 && spawnAge < 12000) return false;
    return true;
}

function agentIdentityText(sprite) {
    const baseName = String(sprite.agent?.name || sprite.agent?.displayName || '').trim() || 'Agent';
    if (sprite.labelPlate) return sprite.nickname ? `${baseName} ${sprite.nickname}` : baseName;
    return sprite.readVerb || baseName;
}

// S13 — the T2 plate stays inside the visible canvas: a body at the edge
// keeps its plate whole (shifted along the edge), never cut by the frame
// or the Activity Panel beside it. Screen px, applied by AgentSprite.
// Returns false when no part of the body is in the canvas: a plate held
// at the edge for an unseen body would be an orphan.
function clampIdentityPlate(renderer, sprite, viewport, zoom) {
    if (!renderer.camera?.worldToScreen || !viewport?.width) return true;
    const point = renderer.camera.worldToScreen(sprite.x, sprite._visualAnchorY?.() ?? sprite.y);
    const box = sprite._bodyBox;
    const bodyLeft = point.x + (box ? box.left : -12) * zoom;
    const bodyRight = point.x + (box ? box.right : 12) * zoom;
    const bodyTop = point.y + (box ? box.top : -48) * zoom;
    const bodyBottom = point.y + (box ? box.bottom : 0) * zoom;
    if (bodyRight <= 0 || bodyLeft >= viewport.width || bodyBottom <= 0 || bodyTop >= viewport.height) return false;
    const width = identityWidth(renderer, sprite, true);
    const top = point.y + (typeof sprite.identityLabelTopPx === 'function' ? sprite.identityLabelTopPx(zoom) : identityLabelTop(zoom));
    const left = point.x - Math.round(width / 2);
    const margin = 4;
    let shiftX = 0;
    if (left < margin) shiftX = margin - left;
    else if (left + width > viewport.width - margin) shiftX = viewport.width - margin - (left + width);
    let shiftY = 0;
    const bottom = top + IDENTITY_LABEL.plateHeight;
    if (bottom > viewport.height - margin) shiftY = viewport.height - margin - bottom;
    sprite.labelShiftX = Math.round(shiftX);
    sprite.labelShiftY = Math.round(shiftY);
    return true;
}

// True when a T4 name rect (world units) crosses the drawn body of any
// other visible villager.
function nameRectHitsOtherBody(renderer, rect, owner, sprites) {
    const grid = renderer._overlayBodyGrid;
    if (grid && sprites === renderer._overlayPrioritizedSprites && sprites.length > 32) {
        // Build lazily. Overview and decision focus often admit no T4
        // candidates at all. Keep the unlifted body geometry of the scan.
        if (grid.built !== grid.generation) {
            grid.built = grid.generation;
            for (const other of sprites) {
                const box = other._bodyBox;
                if (!box) continue;
                const body = other._nameObstacle ||= {};
                body.x = other.x + box.left;
                body.y = other.y + box.top;
                body.w = box.right - box.left;
                body.h = box.bottom - box.top;
                renderer._insertRectGridItem(grid, body);
            }
        }
        return overlaySlotPlanner._rectGridHasOverlap.call(renderer, grid, rect, owner._nameObstacle);
    }
    for (const other of sprites) {
        if (other === owner) continue;
        const box = other._bodyBox;
        if (!box) continue;
        const left = other.x + box.left;
        const top = other.y + box.top;
        if (rect.x < left + (box.right - box.left)
            && rect.x + rect.w > left
            && rect.y < top + (box.bottom - box.top)
            && rect.y + rect.h > top) return true;
    }
    return false;
}

// True when a candidate name-tag rect overlaps the front band of a static
// prop that draws IN FRONT of the agent (baseY > spriteY, matching the
// depth sort). Props behind the agent draw under the tag and stay allowed.
function nameSlotRectHitsProp(renderer, rect, spriteY) {
    const index = renderer._propFootprintIndex;
    if (!index || !index.size) return false;
    const x0 = Math.floor(rect.x / NAME_SLOT_PROP_CELL);
    const x1 = Math.floor((rect.x + rect.w) / NAME_SLOT_PROP_CELL);
    const y0 = Math.floor(rect.y / NAME_SLOT_PROP_CELL);
    const y1 = Math.floor((rect.y + rect.h) / NAME_SLOT_PROP_CELL);
    for (let cx = x0; cx <= x1; cx++) {
        for (let cy = y0; cy <= y1; cy++) {
            const bucket = index.get(`${cx},${cy}`);
            if (!bucket) continue;
            for (const propRect of bucket) {
                if (propRect.baseY <= spriteY) continue;
                if (renderer._rectsOverlap(rect, propRect)) return true;
            }
        }
    }
    return false;
}
