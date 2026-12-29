import { hash31 as stableHash } from '../../domain/utils/ColorMath.js';
import { isAttentionStatus } from '../../domain/services/StatusResolver.js';
import { eventBus } from '../../domain/events/DomainEvent.js';
import { WORLD_BODY_FONT_11 } from '../../config/theme.js';
import { labelFontRevision, measureLabelText } from './WorldLabelKit.js';
import { tileToWorld, worldToTile } from './Projection.js';
import { isAgentMessageTool, isCommandToolName, isTaskCommandInput } from '../../domain/services/ToolIdentity.js';
import { compactToolLabel, toolVerbLabel } from '../../domain/services/ToolCatalog.js';
import { isClaudeSubagent } from '../../application/SpendLedger.js';
import { normalizeCostSource } from '../../domain/value-objects/TokenUsage.js';
import { providerColor } from './ArrivalDeparture.js';
import { resolveObservation } from '../../domain/services/ObservationCertainty.js';
import { ALPHA_QUANTA, FAILURE, FAILURE_OUTLINE, PEAK, STONE_RAMP, bracket, defineMoment, diamond, dottedCurve, gradeTone, momentPhase, momentRectClear, resolveMomentAnchor, snap } from './EffectStamps.js';
import { fillPixelEllipse } from './PixelShapes.js';
import { noteMoment } from './MomentTally.js';
import { toolResultOutcome } from '../../application/OutcomeSignals.js';
import { sharedTables, tableStillShared, samePlace, levelSite } from './GuildWork.js';
import { drawWorktable } from './GuildFurniture.js';
import { villagerOccluder } from './EmitterCuts.js';
import { sourceGeneration } from './Compositor.js';
import { releaseCanvasBackingStore, releaseCanvasMap } from './CanvasBudget.js';
import { postcardFrame } from './Postcard.js';

const CARVE_CACHE_LIMIT = 48;

const MAX_ITEMS_PER_KIND = 10;
const SNAPSHOT_TTL_MS = 18000;
const FORGE_HANDOFF_WINDOW_MS = 45000;
const TOKEN_ITEM_TTL_MS = 22000;
const COMMAND_ITEM_TTL_MS = 16000;
const RITUAL_TOKEN_DELTA_THRESHOLD = 256;
const CACHE_CARGO_CRYSTAL = '#9fd8f0';
const CACHE_CARGO_ORE = '#5c554b';
const CACHE_CARGO_CRYSTAL_COLORS = ['#bfe9ff', '#8fd0f4', '#e6f8ff'];
const CACHE_CARGO_ORE_COLORS = ['#5c554b', '#3f3a33', '#7e6a50'];
const CACHE_CLASS_DELTA_THRESHOLD = 64;
// Chat direction lines fade linearly over this window from the last
// observed message activity, so older messages read as fainter links.
const CHAT_LINE_MESSAGE_FADE_MS = 8000;
const PRESENCE_RECENCY_MS = 60000;
const PRESENCE_EMIT_INTERVAL_MS = 500;
const PRESENCE_DORMANT_THRESHOLD = 0.1;
// Archive shelf-fill keyed to local-search counter.
// Decay over 2 min so a burst of 6 reads gives full intensity for ~30 s then fades.
const ARCHIVE_READ_TOOLS = new Set(['Read', 'Grep', 'Glob', 'LS']);
const ARCHIVE_READ_DECAY_HALFLIFE_S = 120;
const ARCHIVE_READ_FULL_INTENSITY_COUNT = 6;

// 4.3 — the assay bench's rolling memory. Sixty one-second buckets, filled
// only from positive, non-reset deltas between two consecutive *observations*
// of the same session, so the trays measure what was seen in the last minute
// rather than a share of a lifetime pile.
const ASSAY_BUCKETS = 60;
// 4.3 — spend is only ever a difference between two fresh observations that
// agree on provenance. A source flip, a pricing-revision change or a negative
// delta ends the window and is disclosed as a gap; it never becomes a spike.
// Providers that report no usage split at all (Grok is context-only) never
// reach these buckets: `tokens.availability === 'unavailable'` excludes them.
const ASSAY_COST_STAMP_LIMIT = 6;
// 4.4 — the Forge workload. Deduplicated `tool:invoked` events that the
// canonical classifier routed to the Forge *and* whose reason is a file
// mutation. These are observed edit *calls*: not successful edits, not lines
// changed, not productivity.
const FORGE_WORKLOAD_BUCKETS = 60;
const FORGE_EDIT_REASONS = new Set([
    'edit-file',
    'write-file',
    'patch-file',
    'edit-notebook',
    'modify-files',
]);
// Documented billet thresholds: one billet for any observed call in the
// window, two from four, three from ten. The exact count is one inspection
// away, so the tiers never have to carry it.
const FORGE_BILLET_THRESHOLDS = [1, 4, 10];
// 4.4 — a long idle banks the hearth. Measured from the last observed Forge
// edit call, and only once this reducer has been watching for at least as
// long: a fresh page has observed nothing, which is not the same as an idle
// workshop.
const FORGE_BANK_IDLE_MS = 600000;

// Activity chips stand on the ground in front of the building's door, never on
// its face: world-texel offsets from the door ground (`_entranceGround`),
// fanned across it.
const CHIP_SLOTS = 4;
const ENTRANCE_CHIP_OFFSETS = [
    { x: -24, y: 0 }, { x: -8, y: 4 }, { x: 8, y: 4 }, { x: 24, y: 0 },
];
// 4.5 — the re-authored mine's yard: the end of the baked track, then along
// the rubble foot toward the SE (sprite-local [56,209] … [140,229]). The ore
// carts are yard objects, so they keep their building-centre offsets.
const MINE_CART_OFFSETS = [
    { x: -72, y: 6 }, { x: -44, y: 14 }, { x: -16, y: 20 }, { x: 12, y: 26 },
];
// W7.2 — outcome chits: one row in front of the activity chips, toward the
// camera, so a result never lands on a billet, a pinned note or a letter.
// The chips reach 5 texels below the door ground (a billet's rim), a broken
// bracket 12 above its foot, and the bracket is 12 wide: the inner chits stand
// 17 below the door ground (at most one shared texel row with a billet) on a
// 13-texel pitch, so two failures side by side never touch. Each building
// holds its newest four; the per-kind cap (10) and the snapshot TTL (18 s)
// still apply.
const OUTCOME_CHIT_OFFSETS = [
    { x: -20, y: 16 }, { x: -7, y: 17 }, { x: 6, y: 17 }, { x: 19, y: 16 },
];
// Where the ground in front of the door is not open ground the row moves, in
// world texels, to the nearest visible apron the camera sees: the Command
// door's front is the moat fence, so its row stands back on the lit plaza at
// the stair foot; the Task board's slides along its apron off the curtain
// wall's corner; the Forge's brazier, the Mine's ore cart and the
// Tavern's yard lamp would stand on it; the Portal's door front is the
// hedge; the lighthouse's door ground is under the Harbor Master's roofs, so
// its row stands at the foot of the tower's own stair; the Harbor's is the
// slipway's water. Every shift keeps the row clear of the chip rows above.
const OUTCOME_ROW_SHIFT = Object.freeze({
    command: { x: -17, y: -34 },
    taskboard: { x: 6, y: 1 },
    forge: { x: 34, y: 2 },
    mine: { x: 14, y: 3 },
    tavern: { x: -6, y: -14 },
    portal: { x: 20, y: -26 },
    watchtower: { x: 16, y: -62 },
    harbor: { x: -8, y: -38 },
});
const NO_SHIFT = Object.freeze({ x: 0, y: 0 });
// Where the entrance tile itself is hidden from the camera, the door ground
// steps back toward the face (tiles, from the entrance tile's centre): the
// Task board's door-front sits under the south curtain wall's crenellations,
// and the mine's beside the wall tower's cap. Every other landmark's door
// ground (including the lighthouse, whose moved entrance at 26,13 stands on
// the open north-west lawn) is its entrance tile's centre.
const DOOR_GROUND_STEP_BACK = Object.freeze({
    taskboard: 1.5,
    mine: 1.3,
});
const OUTCOME_SEEN_LIMIT = 400;
// RG-2 — the plate copy of a neutral outcome chit (`toolResultOutcome`).
const OUTCOME_NEUTRAL_DETAIL = Object.freeze({ refused: 'refused', nomatch: 'no match' });
// D2 — the Mended Mark (Medium): the broken bracket closes in two held steps
// (120 ms each), one cream diamond frame, then a cream rim round the stone
// diamond steps out over the follow-through. The chit then stays the plain
// stone residue for its TTL.
const MEND_MOMENT = defineMoment('medium', { anticipation: 240, peak: 80, follow: 480 });
// D8 — a session's own plan closed (Minor): the checked note seats in one
// held step, takes one cream rim frame, and the rim steps out; no residue.
// The note then waits for the chit gate like every Task board chip.
const PLAN_CLOSED_MOMENT = defineMoment('minor', { anticipation: 120, peak: 80, follow: 200 });
// A chit shows `verb · detail` only while it fits this many screen pixels;
// past that it shows the verb alone, never a word cut in half (S14).
const CHIT_MAX_TEXT_PX = 132;

function toWorld(tileX, tileY) {
    return tileToWorld(tileX, tileY);
}

function tokenTotal(agent) {
    const tokens = agent?.tokens || {};
    const input = Number(tokens.input ?? tokens.totalInput ?? 0) || 0;
    const output = Number(tokens.output ?? tokens.totalOutput ?? 0) || 0;
    const cacheRead = Number(tokens.cacheRead ?? 0) || 0;
    const cacheCreate = Number(tokens.cacheCreate ?? tokens.cacheWrite ?? 0) || 0;
    return input + output + cacheRead + cacheCreate;
}

function tokenClassTotals(agent) {
    const tokens = agent?.tokens || {};
    return {
        input: Math.max(0, Number(tokens.input ?? tokens.totalInput ?? 0) || 0),
        cacheRead: Math.max(0, Number(tokens.cacheRead ?? 0) || 0),
        available: tokens.availability !== 'unavailable',
    };
}

function mixHex(a, b, ratio) {
    const parse = value => {
        const hex = String(value).replace('#', '');
        return [
            Number.parseInt(hex.slice(0, 2), 16),
            Number.parseInt(hex.slice(2, 4), 16),
            Number.parseInt(hex.slice(4, 6), 16),
        ];
    };
    const from = parse(a);
    const to = parse(b);
    const t = Math.max(0, Math.min(1, Number(ratio) || 0));
    return `#${from.map((value, i) => Math.round(value + (to[i] - value) * t).toString(16).padStart(2, '0')).join('')}`;
}

function cargoFromTokenBeat(current, previous, deltaTotal) {
    if (!current.available || !previous.available) return null;
    const cacheReadDelta = current.cacheRead - previous.cacheRead;
    const inputDelta = current.input - previous.input;
    if (cacheReadDelta < 0 || inputDelta < 0) return null;
    const classDeltaTotal = cacheReadDelta + inputDelta;
    if (classDeltaTotal >= CACHE_CLASS_DELTA_THRESHOLD) {
        return {
            ratio: cacheReadDelta / classDeltaTotal,
            source: 'delta',
            cacheRead: cacheReadDelta,
            input: inputDelta,
            deltaTotal,
        };
    }
    const cumulativeTotal = current.cacheRead + current.input;
    if (cumulativeTotal <= 0) return null;
    return {
        ratio: current.cacheRead / cumulativeTotal,
        source: 'cumulative',
        cacheRead: current.cacheRead,
        input: current.input,
        deltaTotal,
    };
}

function formatTokenCount(value) {
    const count = Math.max(0, Number(value) || 0);
    if (count >= 1000) return `${(count / 1000).toFixed(1)}k`;
    return String(Math.round(count));
}

// Exact counts, grouped for reading. The assay bench states quantities; it
// never states a share.
function formatExactCount(value) {
    const count = Math.max(0, Math.round(Number(value) || 0));
    return String(count).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

// A measured window of spend, never a rate extrapolated past what was seen.
function formatWindowUsd(value) {
    const usd = Math.max(0, Number(value) || 0);
    if (usd > 0 && usd < 0.01) return '< $0.01';
    return `~$${usd.toFixed(2)}`;
}

function createRing(size) {
    return { slots: new Array(size).fill(0), stamps: new Array(size).fill(-1) };
}

// One bucket per wall-clock second, so a bucket that falls out of the window
// is recognised by its stamp instead of being shifted.
function ringAdd(ring, now, value) {
    const amount = Number(value) || 0;
    if (amount <= 0) return;
    const size = ring.slots.length;
    const second = Math.floor(now / 1000);
    const index = ((second % size) + size) % size;
    if (ring.stamps[index] !== second) {
        ring.stamps[index] = second;
        ring.slots[index] = 0;
    }
    ring.slots[index] += amount;
}

function ringSum(ring, now) {
    const size = ring.slots.length;
    const oldest = Math.floor(now / 1000) - (size - 1);
    let total = 0;
    for (let index = 0; index < size; index++) {
        if (ring.stamps[index] >= oldest) total += ring.slots[index];
    }
    return total;
}

function ringClear(ring) {
    ring.slots.fill(0);
    ring.stamps.fill(-1);
}

// Same project key the repo tags and the panel use, so "the selected project"
// means one thing everywhere.
function assayProjectKey(agent) {
    return String(agent?.repoRoot || agent?.projectPath || agent?.project || agent?.teamName || agent?.provider || '').trim();
}

// Provenance identity of a cost observation. Any change here ends the window:
// an estimate and a provider invoice are not two samples of one series, and
// neither are two different pricing revisions.
function costProvenanceOf(cost) {
    if (!cost) return null;
    return `${cost.source || 'estimate'}|${cost.rateRevision || ''}|${cost.rateMatch ?? ''}`;
}

function activityKey(agent, kind) {
    return [
        kind,
        agent?.id || 'unknown',
        agent?.currentTool || agent?.lastTool || '',
        agent?.currentToolInput || agent?.lastToolInput || '',
        agent?.lastSessionActivity || '',
    ].join('|');
}

function isTaskCommand(agent) {
    return isTaskCommandInput(`${agent?.currentTool || ''} ${agent?.currentToolInput || ''} ${agent?.lastToolInput || ''}`);
}

function isCommandTool(agent) {
    return isCommandToolName(agent?.currentTool);
}

// The file an edit touched, as its whole base name (no truncation here; the
// chit drops it rather than cut it).
function fileBaseName(input) {
    const name = compactToolLabel(input, '', 80);
    return /[./\\]/.test(String(input || '')) ? name : '';
}

const LANDMARK_ACTIVITY_SCENE_ITEMS = [];
export const LANDMARK_ACTIVITY_SCENE_CATEGORY = Object.freeze({
    id: 'landmark-activity',
    sortBand: 60,
    enumerate({ renderer, renderNow } = {}) {
        const items = LANDMARK_ACTIVITY_SCENE_ITEMS;
        items.length = 0;
        const drawables = renderer?.landmarkActivity?.enumerateDrawables?.(renderNow, renderer) ?? [];
        for (let index = 0; index < drawables.length; index++) items.push(drawables[index]);
        return items;
    },
    emitSceneCommands() {
        return null;
    },
    canvasFallback(ctx, drawable, zoom, context = {}) {
        const landmarkActivity = context.renderer?.landmarkActivity || context.landmarkActivity;
        const buildingRenderer = context.buildingRenderer || context.renderer?.buildingRenderer || null;
        // On the ungraded overlay the chips take the frame's C2 grade here;
        // the Canvas depth pass is graded after the draw.
        const lightGrade = context.ungradedOverlay ? buildingRenderer?.atmosphereState?.lightGrade || null : null;
        landmarkActivity?.draw?.(ctx, drawable, zoom, buildingRenderer, lightGrade, context);
    },
    unsupported: 'overlay-safe',
    overlayBand: 60,
});

export class LandmarkActivity {
    constructor({ world, sprites } = {}) {
        this.world = world || null;
        this.sprites = sprites || null;
        this.motionScale = 1;
        this.frame = 0;
        this.items = new Map();
        this.seenSnapshots = new Set();
        this._activityByAgent = new Map();
        this._activityTick = 0;
        this._burstCounts = new Map();
        this._lastHandoffAt = -Infinity;
        this.previousTokenTotals = new Map();
        this.previousTokenClassTotals = new Map();
        this._tokenHitEntries = [];
        this.lastForgeByAgent = new Map();
        // Rolling Read/Grep/Glob/LS counter for the Archive.
        // Decay-based: each update() step multiplies count by exp(-dt / halflife).
        this._archiveReadCounter = { count: 0, lastInvocationTs: 0 };
        this._archiveReadSeen = new Set();
        // 4.3 — per-session assay state: rolling token-class buckets, the last
        // observed class totals, and the cost window with its provenance.
        this._assayByAgent = new Map();
        // The scope the bench reports. Selection is the only thing that
        // narrows it; with nothing selected the bench states an aggregate.
        this._selectedAgentId = null;
        this._selectedProject = null;
        this._onAgentSelected = (agent) => {
            this._selectedAgentId = agent?.id || null;
            this._selectedProject = agent ? assayProjectKey(agent) : null;
        };
        this._onAgentDeselected = () => {
            this._selectedAgentId = null;
            this._selectedProject = null;
        };
        eventBus.on('agent:selected', this._onAgentSelected);
        eventBus.on('agent:deselected', this._onAgentDeselected);
        // 4.4 — Forge workload: one bucket per second of deduplicated edit
        // calls, plus the last one observed and when this reducer started
        // watching (an unobserved workshop is not an idle one).
        this._forgeEditRing = createRing(FORGE_WORKLOAD_BUCKETS);
        this._forgeEditSeen = new Set();
        this._lastForgeEditAt = 0;
        this._forgeObservingSince = Date.now();
        this._onToolInvoked = (event) => this._observeForgeEditCall(event);
        eventBus.on('tool:invoked', this._onToolInvoked);
        // W7.2 — how a call *ended*, at the building that owned the call.
        // Only a real exit code lands; an unknown outcome draws nothing
        // (absence is never success).
        this._outcomeSeen = new Set();
        this._outcomeSeqByBuilding = new Map();
        this._onToolResult = (event) => this._observeToolResult(event);
        eventBus.on('tool:result', this._onToolResult);
        this._onOutcomeMended = (event) => this._observeMend(event);
        eventBus.on('outcome:mended', this._onOutcomeMended);
        this._onPlanClosed = (event) => this._observePlanClosed(event);
        eventBus.on('plan:closed', this._onPlanClosed);
        this.agentSprites = [];
        this.worktables = [];
        this._kindIds = new Map();
        this._recencyByType = new Map();
        this._countByType = new Map();
        this._lastPresenceEmit = 0;
        this._disposed = false;
        this._chitRenderer = null;
        this._chitRects = [];
    }

    setMotionScale(scale) {
        this.motionScale = scale === 0 ? 0 : 1;
    }

    update(agents, agentSprites = [], dt = 16, now = Date.now()) {
        if (this._disposed) return;
        this.advance(dt);
        this.reconcile(agents, agentSprites, now);
    }

    advance(dt = 16) {
        if (this._disposed) return;
        this.frame += (dt / 16) * this.motionScale;
        // Decay the Archive read counter before observing new invocations so
        // this frame's bumps remain at their full weight.
        this._decayArchiveReadCounter(dt);
    }

    reconcile(agents, agentSprites = [], now = Date.now()) {
        if (this._disposed) return;
        this.agentSprites = Array.isArray(agentSprites)
            ? agentSprites
            : Array.from(agentSprites || []);
        const agentList = Array.isArray(agents) ? agents : Array.from(agents || []);
        this._burstCounts.clear();
        this._activityTick++;
        for (const agent of agentList) {
            if (!agent?.id) continue;
            let state = this._activityByAgent.get(agent.id);
            if (!state) {
                state = {};
                this._activityByAgent.set(agent.id, state);
            }
            state.tick = this._activityTick;
            state.sprite = null;
            state.visiting = null;
            const classes = tokenClassTotals(agent);
            this._observeTokens(agent, now, classes);
            this._observeAssay(agent, now, classes);
            // The rolling history can be smaller than one live roster. Keep
            // the held snapshot with its agent so eviction never replays it.
            const tool = agent.currentTool;
            const input = agent.currentToolInput || agent.lastToolInput;
            const building = tool && agent.targetBuildingType;
            if (state.tool === tool && state.input === input && state.building === building
                && state.stamp === agent.lastSessionActivity) continue;
            state.tool = tool;
            state.input = input;
            state.building = building;
            state.stamp = agent.lastSessionActivity;
            state.arrived = null;
            this._observeToolActivity(agent, now, building);
            this._observeArchiveReadActivity(agent, now);
        }

        this._pruneAgentState(now);
        this._refreshBuildingCounts();
        this._observeCommandRelationships(agentList, now);
        this._reconcileWorktables(now);
        this._refreshArrivedItemTtls(now);
        this._expireItems(now);
        this._maybeEmitPresence(now);
    }

    _pruneAgentState(now) {
        for (const [id, state] of this._activityByAgent) {
            if (state.tick === this._activityTick) continue;
            this._activityByAgent.delete(id);
            this.previousTokenTotals.delete(id);
            this.previousTokenClassTotals.delete(id);
            this._assayByAgent.delete(id);
            this.lastForgeByAgent.delete(id);
        }
        for (const [agentId, forge] of this.lastForgeByAgent) {
            if (now - forge.at > FORGE_HANDOFF_WINDOW_MS) this.lastForgeByAgent.delete(agentId);
        }
    }

    // Avoid constructing hundreds of labels and carts that the per-kind
    // cap would immediately discard. Counters and baselines still see all.
    _admitStamp(kind, agent) {
        const count = this._burstCounts.get(kind) || 0;
        if (count >= MAX_ITEMS_PER_KIND && agent.id !== this._selectedAgentId
            && !(kind === 'token' && isAttentionStatus(agent.status))) return false;
        this._burstCounts.set(kind, count + 1);
        return true;
    }

    getDiagnostics() {
        return {
            items: this.items.size,
            seenSnapshots: this.seenSnapshots.size,
            previousTokenTotals: this.previousTokenTotals.size,
            previousTokenClassTotals: this.previousTokenClassTotals.size,
            lastForgeAgents: this.lastForgeByAgent.size,
            archiveReadKeys: this._archiveReadSeen.size,
            assaySessions: this._assayByAgent.size,
            forgeEditKeys: this._forgeEditSeen.size,
            retainedAgentSprites: this.agentSprites.length,
            disposed: this._disposed,
        };
    }

    dispose() {
        if (this._disposed) return;
        this._disposed = true;
        releaseCanvasMap(this._forgeCarveCache);
        releaseCanvasBackingStore(this._forgeCarveScratch);
        this._forgeCarveScratch = null;
        this.items.clear();
        this.seenSnapshots.clear();
        this._activityByAgent.clear();
        this._burstCounts.clear();
        this.previousTokenTotals.clear();
        this.previousTokenClassTotals.clear();
        this._tokenHitEntries = [];
        this.lastForgeByAgent.clear();
        this._archiveReadSeen.clear();
        this._assayByAgent.clear();
        this._forgeEditSeen.clear();
        ringClear(this._forgeEditRing);
        eventBus.off('agent:selected', this._onAgentSelected);
        eventBus.off('agent:deselected', this._onAgentDeselected);
        eventBus.off('tool:invoked', this._onToolInvoked);
        eventBus.off('tool:result', this._onToolResult);
        eventBus.off('outcome:mended', this._onOutcomeMended);
        eventBus.off('plan:closed', this._onPlanClosed);
        this._outcomeSeen.clear();
        this._outcomeSeqByBuilding.clear();
        this._kindIds.clear();
        this._recencyByType.clear();
        this._countByType.clear();
        this.agentSprites = [];
        this.worktables = [];
        this.world = null;
        this.sprites = null;
        this._archiveReadCounter = { count: 0, lastInvocationTs: 0 };
    }

    _reconcileWorktables(now) {
        const next = sharedTables(this.agentSprites, now);
        // Use the normal work bearing. Restore the authored facing when a
        // partner leaves, unless routing or a conversation has taken over.
        for (const { site, left, right } of this.worktables) {
            for (const sprite of [left, right]) {
                if (next.some(t => t.left === sprite || t.right === sprite)) continue;
                if (!sprite.moving && !sprite.leaving && !sprite.chatPartner && !sprite.visitRole
                    && sprite.behavior?.building === site.building && sprite.behavior.arrivedAt != null) {
                    sprite._faceBuilding?.(this.world?.buildings?.get(site.building), sprite._lastVisitFacingPoint);
                }
            }
        }
        for (const { site, left, right } of next) {
            const building = this.world?.buildings?.get(site.building);
            for (const sprite of [left, right]) {
                if (!(sprite._fidgetActiveMs > 0)) sprite._faceBuilding?.(building, site.center);
            }
        }
        this.worktables = next;
    }

    _tableDrawable(table, renderer, now) {
        const { site, left, right } = table;
        const allocator = renderer.visitTileAllocator;
        const owns = (sprite, place) => {
            const id = sprite.agent.id;
            const held = allocator?.reservations.get(allocator.agentReservationIds.get(id));
            return renderer.agentSprites.get(id) === sprite && held?.agentId === id && held.expiresAt > now
                && held.buildingType === site.building && !held.line && samePlace(held, place);
        };
        // The 250ms tick picks the pair. Recheck both owners at paint time:
        // an alert, failed path or departure must take the board away now.
        if (!tableStillShared(table, now) || !owns(left, site.left) || !owns(right, site.right)
            || !levelSite(site, renderer.surfaceRegistry)) return null;
        const lift = left._currentBridgeLift?.() || 0;
        if (lift !== (right._currentBridgeLift?.() || 0)) return null;
        const { x, y } = site.foot;
        return {
            kind: 'landmark-activity', sortY: y,
            payload: { type: 'worktable', building: site.building, x, y: y - lift, wide: site.wide, alpha: 1 },
        };
    }

    enumerateDrawables(now = Date.now(), renderer = null) {
        if (this._disposed) return [];
        const drawables = [];
        if (renderer && (!renderer._annotationMode || renderer._annotationMode === 'full')) {
            for (const table of this.worktables) {
                const drawable = this._tableDrawable(table, renderer, now);
                if (drawable) drawables.push(drawable);
            }
        }
        // Chit collision rects are per frame; enumeration starts the frame.
        this._chitRects.length = 0;
        for (const item of this.items.values()) {
            const pos = this._itemPosition(item, now);
            if (!pos) continue;
            drawables.push({
                kind: 'landmark-activity',
                sortY: pos.y + (item.sortOffset || 0),
                payload: {
                    ...item,
                    x: pos.x,
                    y: pos.y,
                    progress: pos.progress,
                    alpha: this._itemAlpha(item, now),
                    mendAge: item.mendedAt != null ? now - item.mendedAt : null,
                    age: now - item.createdAt,
                },
            });
        }
        const visible = drawables
            .filter((d) => d.payload.alpha > 0.03)
            .sort((a, b) => a.sortY - b.sortY);
        this._tokenHitEntries = visible
            .filter(drawable => drawable.payload.type === 'token')
            .map(drawable => ({ x: drawable.payload.x, y: drawable.payload.y, item: drawable.payload }));
        return visible;
    }

    hitTestTokenItem(worldX, worldY) {
        for (let i = this._tokenHitEntries.length - 1; i >= 0; i--) {
            const entry = this._tokenHitEntries[i];
            if (Math.hypot(worldX - entry.x, worldY - entry.y) <= 20) return entry.item;
        }
        return null;
    }

    // Counts, never a share: the cart says how much of each class was seen in
    // this beat, and the selected Mine's assay bench carries the 60 s ledger.
    tokenItemTooltip(item) {
        const cargo = item?.cargo;
        if (!cargo) return '';
        const scope = cargo.source === 'cumulative' ? 'session total' : 'observed beat';
        return `${formatExactCount(cargo.input)} input · ${formatExactCount(cargo.cacheRead)} cache read · ${scope}`;
    }

    // `buildingRenderer` supplies the 5.6 face-chit grammar: its visibility
    // gate (selection, hover or zoom >= 3) and its screen-fixed 11 px plate.
    // Every item here is a snapped art-pixel stamp on the ground in front of
    // the door, shown only under that gate; connection paths only while one
    // of their endpoints is selected. `lightGrade` is the C2 grade to apply
    // when drawing to the ungraded overlay (null where the frame is graded
    // afterwards). The Mine's ore carts are yard objects and always draw.
    draw(ctx, drawable, zoom = 1, buildingRenderer = null, lightGrade = null, context = null) {
        const item = drawable?.payload || drawable;
        if (!item) return;
        this._chitRenderer = buildingRenderer;
        this._lightGrade = lightGrade;
        if (item.type === 'worktable') {
            const paint = target => drawWorktable(target, item, lightGrade);
            if (context?.ungradedOverlay) return this._drawDepthCarvedOverlay(ctx, drawable, item, paint);
            return paint(ctx);
        }
        if (item.type === 'token') return this._drawTokenItem(ctx, item);
        if (item.type === 'chat-line' || item.type === 'dispatch-line') {
            if (!this._connectionVisible(item)) return;
            const color = item.type === 'chat-line' ? item.color || '#f2d36b' : '#f6c85f';
            return this._drawConnection(ctx, item, color);
        }
        const carveForge = context?.ungradedOverlay === true
            && (item.type === 'forge' || (item.type === 'outcome' && item.building === 'forge'));
        // Ground stamps (outcomes, billets, notes, letters, handoffs, closed
        // plans) draw at zoom 1–2 too; only their text plates wait for the chit gate.
        const labelled = this._chipVisible(item);
        if (item.type === 'outcome') {
            if (carveForge) {
                return this._drawDepthCarvedOverlay(ctx, drawable, item, this._drawOutcomeItem, labelled);
            }
            return this._drawOutcomeItem(ctx, item, labelled);
        }
        if (item.type === 'plan') return this._drawPlanClosedItem(ctx, item, labelled);
        if (item.type === 'forge') {
            if (carveForge) {
                return this._drawDepthCarvedOverlay(ctx, drawable, item, this._drawForgeItem, labelled);
            }
            return this._drawForgeItem(ctx, item, labelled);
        }
        if (item.type === 'handoff') return this._drawHandoffItem(ctx, item);
        if (item.type === 'task') return this._drawTaskItem(ctx, item, labelled);
        if (item.type === 'command') return this._drawCommandItem(ctx, item, labelled);
    }

    // On the GPU path, Forge billets and verb pills replay on the ungraded
    // overlay above the scene pass. Depth-carve any villager that sorts in
    // front of this item so foreground villagers always paint over them.
    _drawDepthCarvedOverlay(ctx, drawable, item, drawFn, labelled = false) {
        const sortY = Number.isFinite(drawable?.sortY) ? drawable.sortY : item.y;
        const x = snap(item.x);
        const y = snap(item.y);
        const table = item.type === 'worktable';
        // Resolve and claim the row even on a cache hit. A previous chit, a
        // moving body or the camera's safe area may have displaced this plate.
        const label = labelled && this._placeTinyLabel(ctx, item, x, y - (item.type === 'forge' ? 12 : 16));
        // The largest bracket spans 12 texels. Pad the seated plate for
        // screen snapping. Worktables retain their original apron clip and
        // already cache their graded bitmaps in GuildFurniture.
        const pad = label ? 3 / (this._chitRenderer._zoom || 1) : 0;
        const x0 = table ? item.x - 100 : label ? Math.min(x - 10, label.left - pad) : x - 10;
        const y0 = table ? item.y - 84 : label ? Math.min(y - 14, label.top - pad) : y - 14;
        const boxW = table ? 200 : 2 * (x - x0);
        const boxH = table ? 96 : (label ? Math.max(y + 6, label.bottom + pad) : y + 6) - y0;
        const occluders = [];
        let moving = false;
        for (const sprite of this.agentSprites || []) {
            const depth = Number.isFinite(sprite?._depthSortY) ? sprite._depthSortY : sprite?.y;
            if (!sprite?._bodyBox || !Number.isFinite(sprite.x) || !Number.isFinite(depth) || depth <= sortY
                || sprite.x < x0 - 64 || sprite.x > x0 + boxW + 64
                || sprite.y < y0 - 20 || sprite.y > y0 + boxH + 128) continue;
            const rect = villagerOccluder(sprite);
            if (rect.x < x0 + boxW && rect.x + rect.w > x0 && rect.y < y0 + boxH && rect.y + rect.h > y0) {
                occluders.push(rect);
                if (sprite.moving) moving = true;
            }
        }
        if (!occluders.length || typeof document === 'undefined' || typeof ctx?.getTransform !== 'function') {
            return drawFn.call(this, ctx, item, Boolean(label), label);
        }
        const transform = ctx.getTransform();
        const scaleX = Math.hypot(transform.a, transform.b);
        const scaleY = Math.hypot(transform.c, transform.d);
        if (!(scaleX > 0) || !(scaleY > 0)) return drawFn.call(this, ctx, item, Boolean(label), label);
        const devX = Math.floor(transform.a * x0 + transform.c * y0 + transform.e);
        const devY = Math.floor(transform.b * x0 + transform.d * y0 + transform.f);
        const devW = Math.max(1, Math.ceil(boxW * scaleX) + 2);
        const devH = Math.max(1, Math.ceil(boxH * scaleY) + 2);
        // Age and progress only affect the stepped drop, alpha and mend.
        // Keep live mend phases on the paint path for moment tracking too.
        const animated = this.motionScale !== 0 && (item.age < 350 || (item.mendAge != null
            && item.mendAge < MEND_MOMENT.anticipation + MEND_MOMENT.peak + MEND_MOMENT.follow));
        let key;
        let scratch;
        if (!table && !moving && !animated && item.alpha === 1) {
            key = this._carveKey(item, label, occluders, transform, devX, devY, devW, devH);
            const cache = this._forgeCarveCache ||= new Map();
            scratch = cache.get(key);
            if (scratch) {
                cache.delete(key);
                cache.set(key, scratch);
                return this._blitCarve(ctx, scratch, devX, devY, devW, devH);
            }
            scratch = document.createElement('canvas');
            scratch.width = devW;
            scratch.height = devH;
        } else {
            scratch = this._forgeCarveScratch ||= document.createElement('canvas');
            if (scratch.width < devW) scratch.width = devW;
            if (scratch.height < devH) scratch.height = devH;
        }
        const sctx = scratch.getContext('2d');
        if (!sctx) return drawFn.call(this, ctx, item, Boolean(label), label);
        sctx.setTransform(1, 0, 0, 1, 0, 0);
        sctx.imageSmoothingEnabled = false;
        sctx.globalCompositeOperation = 'source-over';
        sctx.globalAlpha = 1;
        sctx.clearRect(0, 0, devW, devH);
        sctx.setTransform(transform.a, transform.b, transform.c, transform.d, transform.e - devX, transform.f - devY);
        drawFn.call(this, sctx, item, Boolean(label), label);
        sctx.globalCompositeOperation = 'destination-out';
        sctx.globalAlpha = 1;
        sctx.fillStyle = '#000';
        for (const rect of occluders) {
            if (rect.sx !== undefined && rect.image) {
                sctx.drawImage(rect.image, rect.sx, rect.sy, rect.w, rect.h, rect.x, rect.y, rect.w, rect.h);
            } else if (rect.image) {
                sctx.drawImage(rect.image, rect.x, rect.y);
            } else {
                sctx.fillRect(Math.floor(rect.x), Math.floor(rect.y), Math.ceil(rect.w) + 1, Math.ceil(rect.h) + 1);
            }
        }
        sctx.setTransform(1, 0, 0, 1, 0, 0);
        sctx.globalCompositeOperation = 'source-over';
        if (key) {
            const cache = this._forgeCarveCache;
            if (cache.size >= CARVE_CACHE_LIMIT) {
                const oldest = cache.keys().next().value;
                releaseCanvasBackingStore(cache.get(oldest));
                cache.delete(oldest);
            }
            cache.set(key, scratch);
        }
        this._blitCarve(ctx, scratch, devX, devY, devW, devH);
    }

    _carveKey(item, label, occluders, transform, devX, devY, devW, devH) {
        // Use the resolved inks so equivalent grades share a stamp.
        const inks = item.type === 'forge' ? this._tone('#3d2517') + this._tone('#c8682e') + this._tone('#f08a4b')
            : item.failed ? this._tone(FAILURE) + this._tone(FAILURE_OUTLINE)
            : this._tone(STONE_RAMP[0]) + this._tone(STONE_RAMP[1]) + this._tone(STONE_RAMP[2]);
        const { a, b, c, d, e, f } = transform;
        let key = JSON.stringify([
            item.type, item.building, item.x, item.y, item.failed, item.neutral, inks,
            label && [label.text, label.cy, this._chitRenderer._zoom, labelFontRevision, postcardFrame()],
            a, b, c, d, e - devX, f - devY, devW, devH,
        ]);
        for (const { x, y, w, h, sx, sy, image } of occluders) {
            key += `|${x},${y},${w},${h}`;
            if (image) {
                key += `,${sx},${sy},${sourceGeneration(image)},${image.width},${image.height}`;
                if (image.__cvGeneration != null || image.__cvSourceGeneration != null || image.__cvRevision != null) {
                    key += JSON.stringify([image.__cvGeneration, image.__cvSourceGeneration, image.__cvRevision]);
                }
            }
        }
        return key;
    }

    _blitCarve(ctx, scratch, devX, devY, devW, devH) {
        ctx.save();
        ctx.setTransform(1, 0, 0, 1, 0, 0);
        ctx.imageSmoothingEnabled = false;
        ctx.drawImage(scratch, 0, 0, devW, devH, devX, devY, devW, devH);
        ctx.restore();
    }

    _tone(hex) {
        return gradeTone(hex, this._lightGrade);
    }

    _chipVisible(item) {
        const plates = this._chitRenderer;
        if (typeof plates?._chitsVisible !== 'function') return false;
        if (item.type === 'handoff') return plates._chitsVisible('forge') || plates._chitsVisible('taskboard');
        return plates._chitsVisible(item.building || null);
    }

    _connectionVisible(item) {
        const selected = this._selectedAgentId;
        return Boolean(selected) && (selected === item.agentId || selected === item.partnerId);
    }

    _observeToolActivity(agent, now, building = agent?.targetBuildingType) {
        if (!agent?.currentTool) return;
        if (building === 'forge') this._addForgeItem(agent, now);
        if (building === 'taskboard') this._addTaskItem(agent, now);
        // Subagent transitions now manifest as Portal summon rituals (handled
        // by RitualConductor); suppress the duplicate Command Center SUMMON
        // stub here.
        if (agent.currentTool === 'Task' || agent.currentTool === 'Agent') return;
        if (building === 'command' || isCommandTool(agent)) this._addCommandItem(agent, now);
    }

    _observeArchiveReadActivity(agent, now) {
        const tool = agent?.currentTool;
        if (!tool || !ARCHIVE_READ_TOOLS.has(tool)) return;
        // Dedupe per (agent, sessionActivity, tool, toolInput) so a held
        // snapshot doesn't bump the counter every frame.
        const key = [
            agent.id || 'unknown',
            tool,
            agent.currentToolInput || agent.lastToolInput || '',
            agent.lastSessionActivity || '',
        ].join('|');
        if (this._archiveReadSeen.has(key)) return;
        this._archiveReadSeen.add(key);
        if (this._archiveReadSeen.size > 240) {
            this._archiveReadSeen = new Set([...this._archiveReadSeen].slice(-160));
        }
        this._archiveReadCounter.count += 1;
        this._archiveReadCounter.lastInvocationTs = now;
        this._recencyByType.set('archive', now);
    }

    _decayArchiveReadCounter(dt) {
        const count = this._archiveReadCounter.count;
        if (count <= 0) return;
        const seconds = Math.max(0, Number(dt) || 0) / 1000;
        if (seconds <= 0) return;
        const next = count * Math.exp(-seconds / ARCHIVE_READ_DECAY_HALFLIFE_S);
        this._archiveReadCounter.count = next < 0.01 ? 0 : next;
    }

    getArchiveReadIntensity() {
        const count = this._archiveReadCounter.count || 0;
        if (count <= 0) return 0;
        return Math.max(0, Math.min(1, count / ARCHIVE_READ_FULL_INTENSITY_COUNT));
    }

    // ── 4.3 The Mine assay bench ────────────────────────────────────────────
    //
    // One bounded record per observed session. Everything here is a difference
    // between two consecutive observations of the *same* session: a first
    // observation is a baseline, a counter that went backwards is a reset, and
    // a provider that reports no usage split at all never enters the window.
    _observeAssay(agent, now, classes = tokenClassTotals(agent)) {
        if (!agent?.id) return;
        let record = this._assayByAgent.get(agent.id);
        if (!record) {
            record = {
                project: assayProjectKey(agent),
                input: createRing(ASSAY_BUCKETS),
                cacheRead: createRing(ASSAY_BUCKETS),
                lastInput: null,
                lastCacheRead: null,
                available: classes.available,
                coveredFrom: null,
                cost: {
                    // Keep exact change times. The first inclusive lead
                    // observation can split a helper's one-second bucket.
                    deltas: new Map(),
                    intervals: [],
                    lastUsd: null,
                    provenance: null,
                    source: null,
                    gapAt: null,
                    coveredFrom: null,
                },
            };
            this._assayByAgent.set(agent.id, record);
        }
        record.project = assayProjectKey(agent);
        record.parent = isClaudeSubagent(agent) ? agent.parentSessionId : null;
        record.root = record.parent ? agent.rootSessionId : null;
        record.available = classes.available;

        if (!classes.available) {
            // Unknown is not zero: the class buckets stop and the tray says so.
            record.lastInput = null;
            record.lastCacheRead = null;
            record.coveredFrom = null;
        } else if (record.lastInput === null || record.lastCacheRead === null) {
            record.lastInput = classes.input;
            record.lastCacheRead = classes.cacheRead;
            record.coveredFrom = now;
        } else {
            const inputDelta = classes.input - record.lastInput;
            const cacheDelta = classes.cacheRead - record.lastCacheRead;
            if (inputDelta < 0 || cacheDelta < 0) {
                // Counter reset: the retained buckets belong to a series that
                // no longer exists, so coverage restarts here.
                ringClear(record.input);
                ringClear(record.cacheRead);
                record.coveredFrom = now;
            } else {
                ringAdd(record.input, now, inputDelta);
                ringAdd(record.cacheRead, now, cacheDelta);
            }
            record.lastInput = classes.input;
            record.lastCacheRead = classes.cacheRead;
        }

        this._observeAssayCost(agent, record, now);
        const window = record.cost;
        const inclusive = agent.cost?.includesSubagents === true && window.coveredFrom !== null;
        if (inclusive) {
            const intervals = window.intervals;
            if (window.inclusive && intervals.length) intervals.at(-1).end = now;
            else intervals.push({ start: now, end: now });
            while (intervals.length && now - intervals[0].end >= ASSAY_BUCKETS * 1000) intervals.shift();
        }
        window.inclusive = inclusive;
    }

    _observeAssayCost(agent, record, now) {
        const cost = agent.cost || null;
        const window = record.cost;
        const usd = Number(cost?.usd);
        const fresh = resolveObservation(agent, now).state === 'fresh';
        const provenance = costProvenanceOf(cost);
        if (cost?.usd == null || cost.availability === 'unavailable' || !Number.isFinite(usd) || !fresh) {
            // An unfresh or unpriced observation ends the series without
            // claiming anything about the interval it covered.
            window.lastUsd = null;
            window.coveredFrom = null;
            window.provenance = provenance;
            window.source = cost?.source || null;
            return;
        }
        if (window.provenance !== provenance) {
            // Provenance or pricing revision changed: the window restarts and
            // the discontinuity is disclosed rather than absorbed.
            if (window.provenance !== null) window.gapAt = now;
            window.deltas.clear();
            window.intervals.length = 0;
            window.provenance = provenance;
            window.lastUsd = usd;
            window.coveredFrom = now;
            window.source = cost.source;
            return;
        }
        window.source = cost.source;
        if (window.lastUsd === null) {
            window.lastUsd = usd;
            window.coveredFrom = now;
            return;
        }
        const delta = usd - window.lastUsd;
        window.lastUsd = usd;
        if (delta < 0) {
            window.deltas.clear();
            window.intervals.length = 0;
            window.gapAt = now;
            window.coveredFrom = now;
            return;
        }
        if (delta > 0) {
            for (const at of window.deltas.keys()) {
                if (now - at < ASSAY_BUCKETS * 1000) break;
                window.deltas.delete(at);
            }
            window.deltas.set(now, (window.deltas.get(now) || 0) + delta);
        }
    }

    // A session figure can cover nested Claude helpers, but not a separate
    // delegate or MCP job. Only a usable figure in this scope replaces them.
    _assayCrewIntervals(record, project, now) {
        let intervals = null;
        for (let depth = 0; record?.parent && depth < 8; depth++) {
            record = this._assayByAgent.get(record.parent) || this._assayByAgent.get(record.root);
            if (!record?.cost.inclusive || (project && record.project !== project)) continue;
            const { gapAt } = record.cost;
            if (gapAt === null || now - gapAt >= ASSAY_BUCKETS * 1000) {
                intervals = intervals ? intervals.concat(record.cost.intervals) : record.cost.intervals;
            }
        }
        return intervals;
    }

    // The bench's reported state. Scope is the selected session's project when
    // there is one, and an explicitly labelled aggregate otherwise; at a
    // hundred sessions this stays two sums, a stamp count, and one breakdown.
    getMineAssay(now = Date.now()) {
        const project = this._selectedProject || null;
        let input = 0;
        let cacheRead = 0;
        let covered = 0;
        let unknown = 0;
        let usd = 0;
        let costCovered = 0;
        let missing = 0;
        let gap = false;
        let mixed = false;
        const stamps = [];
        for (const record of this._assayByAgent.values()) {
            if (project && record.project !== project) continue;
            if (record.available && record.coveredFrom !== null) {
                covered += 1;
                input += ringSum(record.input, now);
                cacheRead += ringSum(record.cacheRead, now);
            } else {
                unknown += 1;
            }
            const window = record.cost;
            const intervals = this._assayCrewIntervals(record, project, now);
            let amount = 0;
            for (const [at, delta] of window.deltas) {
                if (now - at >= ASSAY_BUCKETS * 1000) continue;
                if (!intervals?.some(({ start, end }) => start < at && at <= end)) amount += delta;
            }
            if (intervals && !amount) continue;
            const windowGap = window.gapAt !== null && now - window.gapAt < ASSAY_BUCKETS * 1000;
            if (windowGap) gap = true;
            if (window.coveredFrom === null || windowGap) {
                missing += 1;
                continue;
            }
            costCovered += 1;
            usd += amount;
            const source = normalizeCostSource(window.source);
            if (source === 'mixed') mixed = true;
            if (stamps.length < ASSAY_COST_STAMP_LIMIT) {
                stamps.push(source);
            }
        }
        const sessions = covered + unknown;
        const coverage = costCovered === 0 ? 'none' : (gap || missing > 0) ? 'insufficient' : 'ok';
        return {
            project,
            sessions,
            tokens: {
                input: covered > 0 ? input : null,
                cacheRead: covered > 0 ? cacheRead : null,
                unknown,
                covered,
                label: covered > 0
                    ? `${formatExactCount(input)} input · ${formatExactCount(cacheRead)} cache read · observed last 60s`
                    : 'input unknown · cache read unknown · observed last 60s',
            },
            cost: {
                usd: costCovered > 0 ? usd : null,
                coverage,
                missing,
                covered: costCovered,
                stamps,
                stampOverflow: Math.max(0, costCovered - stamps.length),
                label: costCovered > 0
                    ? `${formatWindowUsd(usd)} / last min${mixed ? ' · incl. est.' : ''}`
                    : 'insufficient coverage',
                note: missing > 0
                    ? `${missing} session${missing === 1 ? '' : 's'} uncovered`
                    : '',
            },
        };
    }

    // ── 4.4 The Forge workload ──────────────────────────────────────────────
    //
    // `tool:invoked` is already one event per new invocation identity; the
    // extra key here keeps a re-emitted snapshot from counting twice. Only the
    // canonical classifier decides what belongs to the Forge, and only its
    // file-mutation reasons count: an inspection or a shell run is not an edit
    // call, and an edit call is not a successful edit.
    _observeForgeEditCall(event) {
        if (this._disposed) return;
        if (event?.building !== 'forge') return;
        if (!FORGE_EDIT_REASONS.has(event?.reason)) return;
        const at = Number(event.ts);
        const now = Number.isFinite(at) ? at : Date.now();
        const key = [event.agentId || 'unknown', event.tool || '', event.input || '', now].join('|');
        if (this._forgeEditSeen.has(key)) return;
        this._forgeEditSeen.add(key);
        if (this._forgeEditSeen.size > 240) {
            this._forgeEditSeen = new Set([...this._forgeEditSeen].slice(-160));
        }
        ringAdd(this._forgeEditRing, now, 1);
        this._lastForgeEditAt = Math.max(this._lastForgeEditAt, now);
        this._recencyByType.set('forge', now);
    }

    getForgeWorkload(now = Date.now()) {
        const editCalls = Math.round(ringSum(this._forgeEditRing, now));
        let tier = 0;
        for (const threshold of FORGE_BILLET_THRESHOLDS) {
            if (editCalls >= threshold) tier += 1;
        }
        const observedFor = Math.max(0, now - this._forgeObservingSince);
        const idleMs = this._lastForgeEditAt ? Math.max(0, now - this._lastForgeEditAt) : observedFor;
        return {
            editCalls,
            tier,
            idleMs,
            // Only a workshop we have actually watched fall quiet banks its
            // hearth; an unobserved one keeps the shipped treatment.
            banked: observedFor >= FORGE_BANK_IDLE_MS && idleMs >= FORGE_BANK_IDLE_MS,
            label: `${formatExactCount(editCalls)} edit call${editCalls === 1 ? '' : 's'} · last 60s`,
        };
    }

    _observeTokens(agent, now, currentClasses = tokenClassTotals(agent)) {
        if (!agent?.id) return;
        const current = tokenTotal(agent);
        const previous = this.previousTokenTotals.get(agent.id);
        const previousClasses = this.previousTokenClassTotals.get(agent.id);
        this.previousTokenTotals.set(agent.id, current);
        this.previousTokenClassTotals.set(agent.id, currentClasses);
        if (previous == null || !previousClasses || current <= previous) return;
        const delta = current - previous;
        if (currentClasses.cacheRead < previousClasses.cacheRead || currentClasses.input < previousClasses.input) return;
        if (delta < 128 || !this._admitStamp('token', agent)) return;
        const cargo = cargoFromTokenBeat(currentClasses, previousClasses, delta);
        if (delta >= RITUAL_TOKEN_DELTA_THRESHOLD) {
            eventBus.emit('tool:invoked', {
                agentId: agent.id,
                tool: '__token_delta',
                input: delta,
                building: 'mine',
                ts: now,
                cargo,
            });
        }
        // The existing yard cart carries the receipt even when the villager
        // is working elsewhere and the physical-visit ritual gate rejects it.
        const id = `token:${agent.id}:${agent.lastSessionActivity || now}:${Math.round(current / 128)}`;
        if (this.items.has(id)) return;
        this.items.set(id, {
            id,
            type: 'token',
            building: 'mine',
            agentId: agent.id,
            createdAt: now,
            expiresAt: now + TOKEN_ITEM_TTL_MS,
            delta,
            cargo,
            slot: stableHash(id) % MINE_CART_OFFSETS.length,
            sortOffset: 4,
        });
        this._recencyByType.set('mine', now);
        this._capKind('token', MAX_ITEMS_PER_KIND, id);
    }

    _observeCommandRelationships(agents, now) {
        for (const agent of agents) {
            if (!agent?.parentSessionId) continue;
            if (Number.isFinite(agent.activityAgeMs) && agent.activityAgeMs > COMMAND_ITEM_TTL_MS) continue;
            const state = this._activityByAgent.get(agent.id);
            const sprite = state?.sprite;
            if (!sprite || (state.dispatchedTo === agent.parentSessionId && state.dispatchedAt === agent.lastSessionActivity)) continue;
            state.dispatchedTo = agent.parentSessionId;
            state.dispatchedAt = agent.lastSessionActivity;
            if (!this._admitStamp('dispatch-line', agent)) continue;
            const id = `dispatch-line:${agent.parentSessionId}:${agent.id}:${agent.lastSessionActivity || 'live'}`;
            if (this.seenSnapshots.has(id)) continue;
            this.seenSnapshots.add(id);
            const command = this._entranceGround('command');
            if (!command) continue;
            this.items.set(id, {
                id,
                type: 'dispatch-line',
                building: 'command',
                agentId: agent.id,
                partnerId: agent.parentSessionId,
                createdAt: now,
                expiresAt: now + 3500,
                startX: command.x,
                startY: command.y,
                endX: sprite.x,
                endY: sprite.y - 42,
                sortOffset: -80,
            });
            this._capKind('dispatch-line', MAX_ITEMS_PER_KIND, id);
        }

        for (const sprite of this.agentSprites) {
            if (!sprite?.agent) continue;
            const agent = sprite.agent;
            if (!sprite.chatPartner) continue;
            // Connections only paint for the selected endpoint.
            if (this.agentSprites.length > MAX_ITEMS_PER_KIND && this._selectedAgentId !== agent.id
                && this._selectedAgentId !== sprite.chatPartner.agent?.id) continue;
            if (isAgentMessageTool(agent.currentTool, agent.currentToolInput)) {
                const id = `chat-line:${agent.id}:${sprite.chatPartner.agent?.id || 'target'}`;
                const activityStamp = agent.lastSessionActivity || null;
                const existing = this.items.get(id);
                if (existing) {
                    // Track moving sprites and keep the item alive without
                    // resetting createdAt, so fade-in happens once and the
                    // message-age fade is measured from real activity.
                    existing.expiresAt = now + 2500;
                    existing.startX = sprite.x;
                    existing.startY = sprite.y - 48;
                    existing.endX = sprite.chatPartner.x;
                    existing.endY = sprite.chatPartner.y - 48;
                    if (activityStamp && activityStamp !== existing.activityStamp) {
                        existing.activityStamp = activityStamp;
                        existing.messageAt = now;
                    }
                } else if (this._admitStamp('chat-line', agent)) {
                    this.items.set(id, {
                        id,
                        type: 'chat-line',
                        building: 'command',
                        agentId: agent.id,
                        partnerId: sprite.chatPartner.agent?.id || null,
                        createdAt: now,
                        expiresAt: now + 2500,
                        messageAt: now,
                        activityStamp,
                        startX: sprite.x,
                        startY: sprite.y - 48,
                        endX: sprite.chatPartner.x,
                        endY: sprite.chatPartner.y - 48,
                        color: providerColor(agent.provider),
                        sortOffset: -60,
                    });
                    this._capKind('chat-line', MAX_ITEMS_PER_KIND, id);
                }
            }
        }
    }

    _addForgeItem(agent, now) {
        const id = activityKey(agent, 'forge');
        if (this.seenSnapshots.has(id)) return;
        this.seenSnapshots.add(id);
        const previous = this.lastForgeByAgent.get(agent.id);
        if (previous?.id !== id) this.lastForgeByAgent.set(agent.id, { id, at: now });
        if (!this._admitStamp('forge', agent)) return;
        const slot = stableHash(id) % CHIP_SLOTS;
        this.items.set(id, {
            id,
            type: 'forge',
            building: 'forge',
            agentId: agent.id,
            createdAt: now,
            expiresAt: now + SNAPSHOT_TTL_MS,
            slot,
            label: toolVerbLabel(agent.currentTool, agent.currentToolInput, agent),
            detail: fileBaseName(agent.currentToolInput),
            sortOffset: 6,
        });
        this._recencyByType.set('forge', now);
        this._capKind('forge', MAX_ITEMS_PER_KIND, id);
    }

    _addTaskItem(agent, now) {
        const id = activityKey(agent, 'task');
        if (this.seenSnapshots.has(id)) return;
        this.seenSnapshots.add(id);
        const forge = this.lastForgeByAgent.get(agent.id);
        if (forge && now - forge.at <= FORGE_HANDOFF_WINDOW_MS) {
            // Consume the edit once. Simultaneous crates would share every
            // pixel of the same path from the Forge to the Task board.
            this.lastForgeByAgent.delete(agent.id);
            if (now !== this._lastHandoffAt) this._addHandoff(agent, now);
        }
        if (!this._admitStamp('task', agent)) return;
        const isCheck = isTaskCommand(agent);

        const slot = stableHash(id) % CHIP_SLOTS;
        this.items.set(id, {
            id,
            type: 'task',
            building: 'taskboard',
            agentId: agent.id,
            createdAt: now,
            expiresAt: now + SNAPSHOT_TTL_MS,
            slot,
            label: isCheck ? 'verify' : toolVerbLabel(agent.currentTool, agent.currentToolInput, agent),
            isCheck,
            sortOffset: 5,
        });
        this._recencyByType.set('taskboard', now);
        this._capKind('task', MAX_ITEMS_PER_KIND, id);
    }

    _addHandoff(agent, now) {
        this._lastHandoffAt = now;
        const handoffId = `handoff:${now}`;
        this.items.set(handoffId, {
            id: handoffId,
            type: 'handoff',
            building: 'forge',
            agentId: agent.id,
            createdAt: now,
            expiresAt: now + 14000,
            sortOffset: 2,
        });
        this._capKind('handoff', MAX_ITEMS_PER_KIND, handoffId);
    }

    _addCommandItem(agent, now) {
        const id = activityKey(agent, 'command');
        if (this.seenSnapshots.has(id)) return;
        this.seenSnapshots.add(id);
        if (!this._admitStamp('command', agent)) return;
        const slot = stableHash(id) % CHIP_SLOTS;
        this.items.set(id, {
            id,
            type: 'command',
            building: 'command',
            agentId: agent.id,
            createdAt: now,
            expiresAt: now + COMMAND_ITEM_TTL_MS,
            slot,
            label: toolVerbLabel(agent.currentTool, agent.currentToolInput, agent),
            sortOffset: -2,
        });
        this._recencyByType.set('command', now);
        this._capKind('command', MAX_ITEMS_PER_KIND, id);
    }

    // W7.2 — one `tool:result` → one chit in front of the owning building's
    // door: a broken bracket for a non-zero exit, a stone residue for exit 0.
    // A null exit (the provider did not say), an unknown building or a
    // repeated result id lands nothing.
    _observeToolResult(event, now = Date.now()) {
        if (this._disposed) return;
        const id = typeof event?.id === 'string' ? event.id : '';
        const building = typeof event?.building === 'string' ? event.building : '';
        const raw = event?.exitCode;
        if (!id || !building || raw === null || raw === undefined || raw === '') return;
        const exitCode = Number(raw);
        if (!Number.isFinite(exitCode)) return;
        if (!this.world?.buildings?.get?.(building)) return;
        const itemId = `outcome:${id}`;
        if (this._outcomeSeen.has(itemId)) return;
        this._outcomeSeen.add(itemId);
        if (this._outcomeSeen.size > OUTCOME_SEEN_LIMIT) {
            this._outcomeSeen.delete(this._outcomeSeen.values().next().value);
        }
        // The building's newest four keep distinct places: live outcomes at
        // one door are always a consecutive run, so `seq % 4` never collides.
        let oldest = null;
        let live = 0;
        for (const item of this.items.values()) {
            if (item.type !== 'outcome' || item.building !== building) continue;
            live += 1;
            if (!oldest || item.seq < oldest.seq) oldest = item;
        }
        if (oldest && live >= OUTCOME_CHIT_OFFSETS.length) {
            this.items.delete(oldest.id);
            const ids = this._kindIds.get('outcome');
            const index = ids ? ids.indexOf(oldest.id) : -1;
            if (index >= 0) ids.splice(index, 1);
        }
        const seq = this._outcomeSeqByBuilding.get(building) || 0;
        this._outcomeSeqByBuilding.set(building, seq + 1);
        // RG-2 — red only for a real non-zero exit. A code derived from an
        // error flag is a refusal and a silent search miss found no match:
        // both draw the hollow stone and never claim an exit code.
        const outcome = toolResultOutcome({ ...event, exitCode });
        const failed = outcome === 'fail';
        const neutral = outcome === 'refused' || outcome === 'nomatch';
        noteMoment(failed ? 'chit:fail' : (neutral ? 'chit:neutral' : 'chit:pass'));
        this.items.set(itemId, {
            id: itemId,
            type: 'outcome',
            building,
            agentId: typeof event.agentId === 'string' ? event.agentId : null,
            createdAt: now,
            expiresAt: now + SNAPSHOT_TTL_MS,
            seq,
            slot: seq % OUTCOME_CHIT_OFFSETS.length,
            exitCode,
            failed,
            neutral,
            label: toolVerbLabel(event.tool, null),
            detail: failed ? `exit ${Math.trunc(exitCode)}` : (OUTCOME_NEUTRAL_DETAIL[outcome] || ''),
            sortOffset: 4,
        });
        this._recencyByType.set(building, now);
        this._capKind('outcome', MAX_ITEMS_PER_KIND, itemId);
    }

    // D2 — `outcome:mended`: the passing result's chit is the mend. The old
    // broken chit, if still on the apron, gives way to it, and the new chit
    // straightens from the bracket into the stone diamond with a fresh TTL.
    _observeMend(event, now = Date.now()) {
        if (this._disposed || !event?.resultId) return;
        const item = this.items.get(`outcome:${event.resultId}`);
        if (!item || item.failed) return;
        if (event.failedId) {
            const brokenId = `outcome:${event.failedId}`;
            if (this.items.delete(brokenId)) {
                const ids = this._kindIds.get('outcome');
                const index = ids ? ids.indexOf(brokenId) : -1;
                if (index >= 0) ids.splice(index, 1);
            }
        }
        item.mendedAt = now;
        noteMoment('mend');
        item.expiresAt = now + SNAPSHOT_TTL_MS;
        item.detail = 'mended';
    }

    // D8 — `plan:closed` (AgentEventStream): one checked note at the Task
    // board for the session whose own plan just went all-done. The copy says
    // "closed": the model's own declaration, not a verified success.
    _observePlanClosed(event, now = Date.now()) {
        if (this._disposed || !event?.agentId || !this.world?.buildings?.get?.('taskboard')) return;
        const id = `plan:${event.agentId}:${Number(event.ts) || now}`;
        if (this.items.has(id)) return;
        this.items.set(id, {
            id,
            type: 'plan',
            building: 'taskboard',
            agentId: String(event.agentId),
            createdAt: now,
            expiresAt: now + SNAPSHOT_TTL_MS,
            slot: stableHash(id) % CHIP_SLOTS,
            label: 'plan',
            detail: 'closed',
            isCheck: true,
            sortOffset: 5,
        });
        this._recencyByType.set('taskboard', now);
        this._capKind('plan', 4, id);
        noteMoment('plan-closed');
    }

    // Refresh ground-stamp TTLs once when an agent physically arrives at the
    // building (so billets, notes, letters and handoffs do not expire mid-walk).
    _refreshArrivedItemTtls(now) {
        if (!this.agentSprites.length || !this.world?.buildings) return;
        for (const item of this.items.values()) {
            if (item.arrivedRefreshed || !item.agentId) continue;
            if (item.type !== 'forge' && item.type !== 'task' && item.type !== 'command' && item.type !== 'handoff') continue;
            const visiting = this._activityByAgent.get(item.agentId)?.visiting;
            if (!visiting) continue;
            const matches = item.type === 'handoff'
                ? (visiting === 'forge' || visiting === 'taskboard')
                : item.building === visiting;
            if (!matches) continue;
            const ttl = item.type === 'command'
                ? COMMAND_ITEM_TTL_MS
                : item.type === 'handoff'
                    ? 14000
                    : SNAPSHOT_TTL_MS;
            item.arrivedRefreshed = true;
            item.expiresAt = Math.max(item.expiresAt, now + ttl);
        }
        // If an active tool's ground stamp already expired during a long commute,
        // re-stamp it once upon arrival so the workshop shows the billet/note/letter.
        for (const state of this._activityByAgent.values()) {
            const building = state.visiting;
            if (!building || state.arrived === building) continue;
            const agent = state.sprite.agent;
            if (!agent.currentTool) continue;
            state.arrived = building;
            const kind = building === 'forge' ? 'forge' : building === 'taskboard' ? 'task' : 'command';
            if (kind === 'command' && (agent.currentTool === 'Task' || agent.currentTool === 'Agent')) continue;
            const id = activityKey(agent, kind);
            if (this.items.has(id)) continue;
            this.seenSnapshots.delete(id);
            if (kind === 'forge') this._addForgeItem(agent, now);
            else if (kind === 'task') this._addTaskItem(agent, now);
            else this._addCommandItem(agent, now);
            const refreshed = this.items.get(id);
            if (refreshed) refreshed.arrivedRefreshed = true;
        }
    }

    _expireItems(now) {
        for (const [id, item] of this.items) {
            if (item.expiresAt <= now) this.items.delete(id);
        }
        if (this.seenSnapshots.size > 400) {
            this.seenSnapshots = new Set([...this.seenSnapshots].slice(-240));
        }
    }

    _capKind(type, max, addedId = null) {
        let ids = this._kindIds.get(type);
        if (!ids) {
            ids = [];
            this._kindIds.set(type, ids);
        }
        if (addedId && (ids.length === 0 || ids[ids.length - 1] !== addedId)) {
            ids.push(addedId);
        }
        while (ids.length && !this.items.has(ids[0])) {
            ids.shift();
        }
        while (ids.length > max) {
            const oldest = ids.shift();
            if (oldest) this.items.delete(oldest);
        }
    }

    _refreshBuildingCounts() {
        this._countByType.clear();
        // Materialize map entries once, outside the sprite loop.
        const buildings = this.world?.buildings ? Array.from(this.world.buildings) : null;
        // Share the sprite lookup and visit checks with dispatch lines
        // and arrivals. Only stationary visitors can refresh a stamp.
        const positioned = this._positionedAgent ||= { position: null };
        for (const sprite of this.agentSprites) {
            if (!sprite?.agent) continue;
            const state = this._activityByAgent.get(sprite.agent.id);
            if (state) state.sprite = sprite;
            if (!buildings || !Number.isFinite(sprite.x) || !Number.isFinite(sprite.y)) continue;
            const tile = worldToTile(sprite.x, sprite.y);
            positioned.position = tile;
            for (const [key, building] of buildings) {
                const visiting = typeof building?.isAgentVisiting === 'function'
                    ? building.isAgentVisiting(positioned)
                    : building?.containsPoint?.(tile.tileX, tile.tileY);
                if (!visiting) continue;
                const type = building.type || key;
                this._countByType.set(type, (this._countByType.get(type) || 0) + 1);
                if (state && !sprite.moving && (type === 'forge' || type === 'taskboard' || type === 'command')) {
                    state.visiting = type;
                }
            }
        }
    }

    _recencyScore(type, now) {
        const last = this._recencyByType.get(type);
        if (!last) return 0;
        const age = now - last;
        if (age <= 0) return 1;
        if (age >= PRESENCE_RECENCY_MS) return 0;
        return 1 - age / PRESENCE_RECENCY_MS;
    }

    _capacityWork(type) {
        const cap = this.world?.buildings?.get(type)?.capacity?.work;
        return Number.isFinite(cap) && cap > 0 ? cap : Infinity;
    }

    _tier(count, recencyScore, capacityWork) {
        if (count >= capacityWork) return 'busy';
        if (count > 0) return 'occupied';
        if (recencyScore >= PRESENCE_DORMANT_THRESHOLD) return 'occupied';
        return 'dormant';
    }

    getBuildingPresence(type, now = Date.now()) {
        const count = this._countByType.get(type) || 0;
        const recencyScore = this._recencyScore(type, now);
        const tier = this._tier(count, recencyScore, this._capacityWork(type));
        return { count, recencyScore, tier };
    }

    _maybeEmitPresence(now) {
        if (now - this._lastPresenceEmit < PRESENCE_EMIT_INTERVAL_MS) return;
        this._lastPresenceEmit = now;
        const buildings = this.world?.buildings;
        if (!buildings || typeof buildings.values !== 'function') return;
        const payload = {};
        for (const building of buildings.values()) {
            if (!building?.type) continue;
            payload[building.type] = this.getBuildingPresence(building.type, now);
        }
        eventBus.emit('building:active-agents', payload);
        // Surface Archive read intensity so BuildingSprite can tier the
        // front-window overlay and door particle spawn rate without coupling.
        eventBus.emit('building:read-intensity', { archive: this.getArchiveReadIntensity() });
        // 4.3 / 4.4 — the two work ledgers the buildings read. Same cadence,
        // same one-way coupling: the reducer measures, the sprite draws.
        eventBus.emit('building:mine-assay', this.getMineAssay(now));
        eventBus.emit('building:forge-workload', this.getForgeWorkload(now));
    }

    _itemPosition(item, now) {
        if (item.type === 'handoff') {
            const start = this._entranceGround('forge');
            const end = this._entranceGround('taskboard');
            if (!start || !end) return null;
            const progress = this.motionScale === 0
                ? 1
                : Math.max(0, Math.min(1, (now - item.createdAt) / 9000));
            const eased = 1 - Math.pow(1 - progress, 3);
            return {
                x: start.x + (end.x - start.x) * eased,
                y: start.y + (end.y - start.y) * eased,
                progress,
            };
        }

        // The mine's carts keep their yard; its outcomes stand at the mouth.
        const yard = item.building === 'mine' && item.type !== 'outcome';
        const anchor = yard ? this._buildingCenter('mine') : this._entranceGround(item.building);
        if (!anchor) return null;
        const outcome = item.type === 'outcome';
        const offsets = yard ? MINE_CART_OFFSETS : (outcome ? OUTCOME_CHIT_OFFSETS : ENTRANCE_CHIP_OFFSETS);
        const offset = offsets[(item.slot || 0) % offsets.length] || offsets[0];
        const shift = outcome ? (OUTCOME_ROW_SHIFT[item.building] || NO_SHIFT) : NO_SHIFT;
        const age = now - item.createdAt;
        // A chip drops onto its spot in two steps, then holds still.
        const drop = this.motionScale && age < 350 ? (age < 175 ? 4 : 2) : 0;
        return {
            x: anchor.x + offset.x + shift.x,
            y: anchor.y + offset.y + shift.y - drop,
            progress: Math.max(0, Math.min(1, age / Math.max(1, item.expiresAt - item.createdAt))),
        };
    }

    _buildingCenter(type) {
        const building = this.world?.buildings?.get(type);
        if (!building) return null;
        const cx = building.position.tileX + building.width / 2;
        const cy = building.position.tileY + building.height / 2;
        return toWorld(cx, cy);
    }

    // The door ground: the centre of the walkable tile at the building's door
    // (stepped back onto the apron where that tile is hidden from the camera),
    // where the activity chips and outcome chits stand.
    _entranceGround(type) {
        const building = this.world?.buildings?.get(type);
        if (!building) return null;
        const entrance = building.entrance;
        if (!entrance) return toWorld(building.position.tileX + building.width / 2, building.position.tileY + building.height + 0.5);
        return toWorld(entrance.tileX + 0.5, entrance.tileY + 0.5 - (DOOR_GROUND_STEP_BACK[type] || 0));
    }

    // C4 stepped follow-through: the envelope lands on 1 / .66 / .33 quanta
    // instead of a continuous fade.
    _itemAlpha(item, now) {
        const ttl = Math.max(1, item.expiresAt - item.createdAt);
        const age = Math.max(0, now - item.createdAt);
        const remaining = Math.max(0, item.expiresAt - now);
        const fadeIn = this.motionScale === 0 ? 1 : Math.min(1, age / 500);
        const fadeOut = Math.min(1, remaining / Math.min(1600, ttl));
        let alpha = Math.max(0, Math.min(1, fadeIn * fadeOut));
        if (item.type === 'chat-line' && item.messageAt) {
            const messageAge = Math.max(0, now - item.messageAt);
            alpha *= Math.max(0, 1 - messageAge / CHAT_LINE_MESSAGE_FADE_MS);
        }
        return Math.ceil(alpha * 3 - 0.001) / 3;
    }

    // Forge: a billet on the apron, dark rim and a lit top edge.
    _drawForgeItem(ctx, item, labelled = true, placement) {
        const x = snap(item.x);
        const y = snap(item.y);
        ctx.save();
        ctx.globalAlpha = item.alpha;
        ctx.fillStyle = this._tone('#3d2517');
        ctx.fillRect(x - 5, y - 3, 10, 5);
        ctx.fillStyle = this._tone('#c8682e');
        ctx.fillRect(x - 4, y - 2, 8, 3);
        ctx.fillStyle = this._tone('#f08a4b');
        ctx.fillRect(x - 4, y - 2, 8, 1);
        if (labelled) this._drawTinyLabel(ctx, item, x, y - 12, '#ffd88a', placement);
        ctx.restore();
    }

    // Forge → Task board: a crate walking the dotted path between the doors.
    _drawHandoffItem(ctx, item) {
        const start = this._entranceGround('forge');
        const end = this._entranceGround('taskboard');
        ctx.save();
        ctx.globalAlpha = item.alpha * 0.66;
        if (start && end) {
            dottedCurve(ctx, start.x, start.y, (start.x + end.x) / 2, (start.y + end.y) / 2, end.x, end.y, {
                step: 6,
                color: this._tone('#f2d36b'),
            });
        }
        const x = snap(item.x);
        const y = snap(item.y);
        ctx.globalAlpha = item.alpha;
        ctx.fillStyle = this._tone('#2d1c12');
        ctx.fillRect(x - 4, y - 6, 9, 7);
        ctx.fillStyle = this._tone('#8a5530');
        ctx.fillRect(x - 3, y - 5, 7, 5);
        ctx.fillStyle = this._tone('#f2d36b');
        ctx.fillRect(x, y - 5, 1, 5);
        ctx.restore();
    }

    // Task board: a pinned note, with a pixel tick when the call is a check.
    _drawTaskItem(ctx, item, labelled = true) {
        const x = snap(item.x);
        const y = snap(item.y);
        ctx.save();
        ctx.globalAlpha = item.alpha;
        ctx.fillStyle = this._tone(item.isCheck ? '#5f4321' : '#4a3420');
        ctx.fillRect(x - 4, y - 8, 9, 9);
        ctx.fillStyle = this._tone(item.isCheck ? '#f2d36b' : '#e2c48a');
        ctx.fillRect(x - 3, y - 7, 7, 7);
        ctx.fillStyle = this._tone('#8a6a48');
        ctx.fillRect(x - 2, y - 5, 5, 1);
        ctx.fillRect(x - 2, y - 3, 5, 1);
        if (item.isCheck) {
            ctx.fillStyle = this._tone('#2c6b45');
            ctx.fillRect(x - 2, y - 2, 1, 1);
            ctx.fillRect(x - 1, y - 1, 1, 1);
            ctx.fillRect(x, y - 2, 1, 1);
            ctx.fillRect(x + 1, y - 3, 1, 1);
            ctx.fillRect(x + 2, y - 4, 1, 1);
        }
        if (labelled) this._drawTinyLabel(ctx, item, x, y - 15, '#ffe7a3');
        ctx.restore();
    }

    _drawPlanClosedItem(ctx, item, labelled = this._chipVisible(item)) {
        const beat = this.motionScale === 0
            ? null
            : momentPhase(item.age ?? Infinity, PLAN_CLOSED_MOMENT);
        const live = beat && beat.phase !== 'done';
        const x = snap(item.x);
        const y = snap(item.y);
        // The anticipation holds the note one texel high, then it seats.
        const lift = beat?.phase === 'anticipation' ? 1 : 0;
        if (live) {
            this._drawTaskItem(ctx, { ...item, y: item.y - lift, alpha: 1, label: '' }, false);
            if (beat.phase === 'peak' || beat.phase === 'follow') {
                ctx.save();
                ctx.globalAlpha = beat.phase === 'peak' ? 1 : ALPHA_QUANTA[beat.step];
                ctx.fillStyle = this._tone(PEAK);
                ctx.fillRect(x - 5, y - 9, 11, 1);
                ctx.fillRect(x - 5, y + 1, 11, 1);
                ctx.fillRect(x - 5, y - 8, 1, 9);
                ctx.fillRect(x + 5, y - 8, 1, 9);
                ctx.restore();
            }
            if (labelled) this._drawTinyLabel(ctx, item, x, y - 15, '#ffe7a3');
            return;
        }
        this._drawTaskItem(ctx, item, labelled);
    }

    // W7.2 — an outcome on the apron. A failure is the failed-push bracket
    // grammar at chit scale (broken top-right corner, static red); a success
    // is the stone residue diamond. Neither moves after its two-step drop.
    _drawOutcomeItem(ctx, item, labelled, placement) {
        const x = snap(item.x);
        const y = snap(item.y);
        ctx.save();
        ctx.globalAlpha = item.alpha;
        const mend = item.mendAge != null
            ? momentPhase(item.mendAge, MEND_MOMENT, { reduced: this.motionScale === 0 })
            : null;
        if (mend?.phase === 'anticipation') {
            // The broken corner closes: broken, then whole, both held.
            bracket(ctx, x, y - 4, {
                width: 9,
                height: 8,
                thickness: 1,
                arm: 3,
                broken: mend.t < 0.5,
                color: this._tone(FAILURE),
                outline: this._tone(FAILURE_OUTLINE),
            });
        } else if (mend?.phase === 'peak') {
            diamond(ctx, x, y - 3, 3, { color: this._tone(PEAK), fill: this._tone(PEAK) });
        } else if (item.failed) {
            bracket(ctx, x, y - 4, {
                width: 9,
                height: 8,
                thickness: 1,
                arm: 3,
                broken: true,
                color: this._tone(FAILURE),
                outline: this._tone(FAILURE_OUTLINE),
            });
        } else if (item.neutral) {
            // RG-2 — a refusal or a search that found nothing: the stone
            // diamond left hollow, neither the failure bracket nor a pass.
            diamond(ctx, x, y - 3, 3, { color: this._tone(STONE_RAMP[0]) });
        } else {
            diamond(ctx, x, y - 3, 3, { color: this._tone(STONE_RAMP[0]), fill: this._tone(STONE_RAMP[1]) });
            ctx.fillStyle = this._tone(STONE_RAMP[2]);
            ctx.fillRect(x - 1, y - 4, 1, 1);
            if (mend?.phase === 'follow') {
                ctx.globalAlpha = item.alpha * ALPHA_QUANTA[mend.step];
                diamond(ctx, x, y - 3, 4, { color: this._tone(PEAK) });
            }
        }
        if (labelled) this._drawTinyLabel(ctx, item, x, y - 16, item.failed ? FAILURE : '#ffe7a3', placement);
        ctx.restore();
    }

    // Mine: the ore cart with its cargo heaped in art pixels — crystal for
    // cache reads, ore for fresh input, in the observed proportion.
    _drawTokenItem(ctx, item) {
        const cargo = item.cargo || null;
        const ratio = cargo ? Math.max(0, Math.min(1, cargo.ratio)) : null;
        const fill = Math.max(0.18, Math.min(1, item.delta / 40000));
        const x = snap(item.x);
        const y = snap(item.y);
        const hasSprite = Boolean(this.sprites?.assets?.get('prop.oreCart'));
        ctx.save();
        ctx.globalAlpha = item.alpha;
        if (hasSprite) {
            this.sprites.drawSprite(ctx, 'prop.oreCart', x, y);
            // Crown the cart's upper ore bed (dy = -27..-21, strictly above the
            // iron tub rim) with dark-outlined pixel crystal/ore chunks rather
            // than smearing an untextured ellipse over the wrought-iron body.
            if (cargo) this._drawTokenCargoHeap(ctx, x, y, ratio, fill);
            else this._drawTokenGoldNuggets(ctx, x, y, fill);
        } else {
            ctx.fillStyle = this._tone('#5a3927');
            ctx.fillRect(x - 15, y - 10, 30, 14);
            const mound = cargo
                ? mixHex(CACHE_CARGO_ORE, CACHE_CARGO_CRYSTAL, Math.round(ratio * 8) / 8)
                : '#f2d36b';
            fillPixelEllipse(ctx, x, y - 15, Math.round(8 + fill * 8), Math.round(3 + fill * 3), this._tone(mound));
            if (cargo) this._drawTokenCargoHeap(ctx, x, y, ratio, fill);
        }
        // No percentage on the Mine: the crystal/ore mix carries the class
        // split, and the exact counts live on the selected bench (4.3).
        ctx.restore();
    }

    _drawTokenGoldNuggets(ctx, x, y, fill = 0.5) {
        const slots = [
            [-6, -22], [1, -22], [7, -23],
            [-3, -26], [4, -26],
        ];
        const count = Math.max(2, Math.min(slots.length, Math.round(2 + fill * 3)));
        const ink = this._tone('#060402');
        const dark = this._tone('#8f6729');
        const mid = this._tone('#c99b44');
        const lit = this._tone('#f2d36b');
        for (let i = 0; i < count; i++) {
            const [dx, dy] = slots[i];
            const px = x + dx;
            const py = y + dy;
            ctx.fillStyle = ink;
            ctx.fillRect(px - 2, py - 2, 5, 4);
            ctx.fillStyle = dark;
            ctx.fillRect(px - 1, py - 1, 3, 2);
            ctx.fillStyle = mid;
            ctx.fillRect(px - 1, py - 1, 2, 1);
            ctx.fillStyle = lit;
            ctx.fillRect(px, py - 1, 1, 1);
        }
    }

    _drawTokenCargoHeap(ctx, x, y, ratio, fill = 1) {
        const bucket = Math.round(Math.max(0, Math.min(1, ratio)) * 8) / 8;
        // Nested across the upper ore bed of prop.oreCart (anchor [24, 36];
        // top ore crest sits at dy = -30..-20, iron rim below dy = -19).
        const slots = [
            [-7, -22], [0, -21], [7, -22],
            [-4, -26], [3, -26], [0, -29],
        ];
        const count = Math.max(3, Math.min(slots.length, Math.round(2 + fill * 4)));
        const crystalSlots = Math.round(count * bucket);
        const ink = this._tone('#060402');
        for (let i = 0; i < count; i++) {
            const [dx, dy] = slots[i];
            const px = x + dx;
            const py = y + dy;
            const crystal = i < crystalSlots;
            const palette = crystal ? CACHE_CARGO_CRYSTAL_COLORS : CACHE_CARGO_ORE_COLORS;
            if (crystal) {
                // Crisp #060402-outlined faceted cyan crystal spire.
                ctx.fillStyle = ink;
                ctx.fillRect(px - 1, py - 3, 3, 6);
                ctx.fillRect(px - 2, py - 2, 5, 4);
                ctx.fillStyle = this._tone('#487f9c');
                ctx.fillRect(px - 1, py - 1, 3, 3);
                ctx.fillStyle = this._tone(palette[i % palette.length]);
                ctx.fillRect(px - 1, py - 2, 2, 3);
                ctx.fillStyle = this._tone('#e6f8ff');
                ctx.fillRect(px, py - 2, 1, 1);
            } else {
                // Dark faceted raw iron-ore lump with warm mineral glint.
                ctx.fillStyle = ink;
                ctx.fillRect(px - 3, py - 2, 6, 4);
                ctx.fillStyle = this._tone('#2d2924');
                ctx.fillRect(px - 2, py - 1, 4, 2);
                ctx.fillStyle = this._tone(palette[i % palette.length]);
                ctx.fillRect(px - 2, py - 1, 3, 1);
                ctx.fillStyle = this._tone('#7e6a50');
                ctx.fillRect(px - 1, py - 1, 1, 1);
            }
        }
    }

    // Command: a sealed letter with a wax dot.
    _drawCommandItem(ctx, item, labelled = true) {
        const x = snap(item.x);
        const y = snap(item.y);
        ctx.save();
        ctx.globalAlpha = item.alpha;
        ctx.fillStyle = this._tone('#50351e');
        ctx.fillRect(x - 5, y - 6, 11, 7);
        ctx.fillStyle = this._tone('#f1ead0');
        ctx.fillRect(x - 4, y - 5, 9, 5);
        ctx.fillStyle = this._tone('#b9ab8a');
        ctx.fillRect(x - 3, y - 4, 1, 1);
        ctx.fillRect(x - 2, y - 3, 1, 1);
        ctx.fillRect(x + 2, y - 3, 1, 1);
        ctx.fillRect(x + 3, y - 4, 1, 1);
        ctx.fillStyle = this._tone('#b3372c');
        ctx.fillRect(x, y - 3, 2, 2);
        if (labelled) this._drawTinyLabel(ctx, item, x, y - 13, '#ffe7a3');
        ctx.restore();
    }

    // Sender → recipient as snapped dots on a gentle arc with a 3×3 terminal
    // at the recipient. Dots march on the slow band; static under reduced
    // motion.
    _drawConnection(ctx, item, color) {
        const mx = (item.startX + item.endX) / 2;
        const my = Math.min(item.startY, item.endY) - 24;
        ctx.save();
        ctx.globalAlpha = item.alpha;
        dottedCurve(ctx, item.startX, item.startY, mx, my, item.endX, item.endY, {
            step: 5,
            color: this._tone(color),
            phase: this.motionScale ? Math.floor(this.frame * 0.12) : 0,
            end: true,
        });
        ctx.restore();
    }

    // Building-front chit: the same screen-fixed 11 px Departure Mono plate as
    // BuildingSprite's chits (its gate already passed in `draw`). The text is
    // one humanised verb, plus the file when the whole `verb · file` fits;
    // never a raw tool id and never a word cut in half (S14). Chits that would
    // overlap one already drawn this frame, a body, a name or a T1 plate step
    // up one plate row (up to three times), then yield rather than print over
    // them (S12: the T5 chit is the lowest tier on the ground).
    // 8.1 — V8: the chit's seat is resolved like a moment's — clear of the
    // chrome and the safe-area edge and of any building sorted in front, slid
    // up the building's own column when it must — and every step up keeps
    // that. A chit never becomes an edge plate: T5 yields instead.
    _drawTinyLabel(ctx, item, x, y, color, placement = this._placeTinyLabel(ctx, item, x, y)) {
        if (!placement) return;
        this._chitRenderer._drawInstrumentPlate(ctx, x, placement.cy, placement.text, {
            color, border: color, type: item.building || null,
        });
    }

    _placeTinyLabel(ctx, item, x, y) {
        const plates = this._chitRenderer;
        const verb = String(item.label || '').toUpperCase();
        if (!verb || typeof plates?._drawInstrumentPlate !== 'function') return;
        const type = item.building || null;
        const unit = 1 / (plates._zoom > 0 ? plates._zoom : 1);
        ctx.save();
        ctx.font = WORLD_BODY_FONT_11;
        const full = item.detail ? `${verb} · ${item.detail}` : verb;
        const text = measureLabelText(ctx, full) <= CHIT_MAX_TEXT_PX ? full : verb;
        const halfWidth = (measureLabelText(ctx, text) + 10) * unit / 2;
        ctx.restore();
        const rowHeight = 17 * unit;
        const seat = resolveMomentAnchor({ x, y }, {
            building: type,
            extent: { left: -halfWidth, top: -rowHeight / 2, right: halfWidth, bottom: rowHeight / 2 },
            id: `chit:${item.id}`,
            kind: 'chit',
            tier: 'minor',
        });
        if (seat.mode === 'edge') return;
        for (let step = 0; step < 4; step++) {
            const cy = seat.y - step * rowHeight;
            const rect = { id: item.id, cy, left: x - halfWidth, right: x + halfWidth, top: cy - rowHeight / 2, bottom: cy + rowHeight / 2 };
            const hit = this._chitRects.some(other => rect.left < other.right && rect.right > other.left
                && rect.top < other.bottom && rect.bottom > other.top)
                || plates._rectHitsSignalOrBody?.({ x: rect.left, y: rect.top, w: rect.right - rect.left, h: rect.bottom - rect.top })
                || (step > 0 && !momentRectClear(rect, { depthY: seat.depthY ?? y }));
            if (hit) continue;
            rect.text = text;
            this._chitRects.push(rect);
            return rect;
        }
    }
}
