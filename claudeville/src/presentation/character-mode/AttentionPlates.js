// T1 — one attention plate per action-needed agent, plus a body beacon
// (plan 5.1, contract C5).
//
// An agent that is waiting on the operator, errored, or rate-limited gets:
//   - a beacon: the authored 8×8 EventShapes motif at 2× over its head, in the
//     status colour on a dark, cut-corner mount (T1b);
//   - a square plate above the beacon: the status word in 8 px Press Start 2P
//     on the status colour, then name, observed wait reason and time-in-state
//     in 11 px Departure Mono on dark walnut, with a three-row notch pointing
//     at the beacon.
//
// Truth rules. The plate is drawn from the sprite's LIVE status every frame
// at full strength for as long as the state holds — never from a Director
// incident's TTL, so a blocked agent cannot fade into looking resolved. It
// is screen-fixed (CSS pixels, whole-pixel geometry, never world-scaled),
// drawn once on the ungraded overlay (no night re-stamp), and never culled by
// the mark governor, decision focus, Ambient or crowd pressure. Plates stack
// without overlapping; three or more same-kind agents whose plates collide or
// whose beacons stand close collapse into a single group plate
// (`NEEDS YOU │ 9 · oldest Wait 1 13s`), and a plate is never pushed more
// than LEADER_MAX from its beacon — it groups instead. Every member keeps its
// own beacon, so each blocked agent stays individually visible.
// An agent outside the view is never clamped onto the frame as if it stood
// there: it gets an edge plate docked on the side it lies beyond, with a
// stepped arrow pointing out, and same-kind edge agents clustered along one
// side merge into one exact group. Nothing action-needed is culled for being
// offscreen.
//
// Wait age as size (Living Isle W5.4). Every mark steps on the one ladder
// `SignalLedger.waitAgeTier` (< 1 / 1–5 / 5–15 / >= 15 min), aged from the
// same instant the plate prints: the 2× motif sits on a 24 px mount,
// gains a 26 px medallion with a one-pixel status-colour ring at 5 minutes,
// and grows to 3× in the same box at 15 minutes. The status cell carries one
// carved notch row per rung above the first. An unknown age claims no rung.
// State changes only — nothing blinks, so reduced motion is identical.
//
// Forms. A wait is named from its first second (the median question is
// answered in two minutes): a plate takes the widest form that finds a clear
// slot within LEADER_MAX — name and reason, then the name alone, then the
// crest chip — and leads further before it gives up a clear wide one. The chip (W4-A, Spec 04 §4.3) is 17 px tall: a 1 px rim, a
// status-colour motif cell (4 + 8 + 4) and a text cell (w + 4 + 1) in plate
// ink — a single shows its age (`45s`, `4m`, `12m`, `1h`, always 3 glyph
// cells: 43 px), a group its exact count (29 px for one digit, 36 for two).
// Age notches, the notch to the beacon and the beacon ladder are the shipped
// ones; every member keeps its own beacon. A plate under the pointer (on the
// plate, its beacon or its body), selected, held by `A` or in READ never
// shrinks to a chip. Edge plates are the same forms behind the arrow cell
// (54 px as a chip), chips only where one edge cannot hold the full plates.
// Grouping is decided on the name plates' natural rects, so a changing form
// never regroups a knot. A chip keeps its full-plate fields (`word`, `text`,
// `age`, `widths`); `compact` and `chip` describe what is drawn. Layer 0
// (Theatre) draws the beacons only; The Glass pass draws each covered chip's
// full twin (`plate.glass`) under its clip.
//
// Your move. A finished lead whose next prompt is the owner's
// (SignalLedger `isYourMove`) wears the same plate in the completed stone hue,
// with its name and minute-grain age, and nothing that calls: no beacon, no
// age notch, no status gain, no edge plate. These plates are placed after
// every urgent one and at most QUIET_FULL_MAX are full, longest waits first;
// the rest are check chips. `layout.count` counts action-needed agents only.
//
// Off-frame tally (W5.6). When a live, silent (not action-needed) agent
// stands wholly beyond the frame, one walnut tab docks on that side with a
// stepped arrow and the exact counts (`4 working · 2 your move · 1 idle`):
// counts only, no names, no text from the agents. T1 plates take their slots
// first; a tab slides along its edge to a clear slot, or is not drawn.
//
// Cost: layout runs over action-needed and your-move agents only (usually
// 0–10) and stays bounded in an outage storm: knots come from a screen grid
// that remembers one link per joined pair of knots, never every pair, and
// slots are tested against a rect index; drawing is ≤ 8 fills + 2 fillText per plate and one cached stamp
// blit per beacon. Static: no motion, so reduced motion is identical.
//
// Resident WebGL2 path (Wave 10 S5, contract §7.4): the mark's graphical
// pixels — leader, beacon, plate rim, status cell, text cell, notch and edge
// arrow — are V9 mark records (`attentionMarkRecords`, flag `screenSpace`,
// rects in backing pixels) that the GPU draws above its composite, and the
// overlay keeps only the ink (`drawAttentionPlates(..., { inkOnly: true })`):
// at the plates' slot it clears each graphic's exact footprint, so nothing
// drawn earlier on the overlay covers a mark, then prints the word, name and
// time. Same geometry, same inks, same order: the page is byte-identical.
// Role 2 (§7.1, action-needed) rides the status-colour pixels — the status
// cell, the notch's status rows and the beacon's motif and age ring (flag
// `actionMark`); rim, text cell, leader, the beacon's dark mount and the
// edge arrow (plate ink) are role 0. Canvas and non-integer DPR keep the
// overlay plates.

import { AgentStatus } from '../../domain/value-objects/AgentStatus.js';
import { isYourMove, waitAgeTier, waitAnchor } from '../../domain/services/SignalLedger.js';
import { STATUS_VISUALS, WORLD_BODY_FONT_11, WORLD_DISPLAY_FONT_8 } from '../../config/theme.js';
import { EFFECT_COLORS } from '../../config/artPalette.js';
import { elapsedTickNow, formatElapsed, formatWaitAge } from '../shared/Formatters.js';
import { agentStatusWord, bucketWord, statusWord, waitReasonLabel } from '../shared/AgentPresentation.js';
import { LABEL_INK, WALNUT, drawOutlinedMotif, fitLabelText, measureLabelText, outlinedMotifStamp, paintWalnutBoard } from './WorldLabelKit.js';
import { GPU_RECORD_FLAGS } from './gpu/GpuWorldPolicy.js';
import { inGlass } from './InspectionGlass.js';
import { postcardFrame } from './Postcard.js';
import {
    OVERLAY_LAYER_ATTENTION,
    clusterAttentionBeacons,
    getAttentionWordWidth,
    reserveAttentionPlates,
} from './SlotAuction.js';

const KIND = Object.freeze({
    [AgentStatus.WAITING_ON_USER]: { word: statusWord(AgentStatus.WAITING_ON_USER, 'upper'), motif: 'needs-you', color: STATUS_VISUALS.waiting_on_user.color, rank: 1 },
    [AgentStatus.ERRORED]: { word: statusWord(AgentStatus.ERRORED, 'upper'), motif: 'alert', color: STATUS_VISUALS.errored.color, rank: 0 },
    [AgentStatus.RATE_LIMITED]: { word: statusWord(AgentStatus.RATE_LIMITED, 'upper'), motif: 'limit-gate', color: STATUS_VISUALS.rate_limited.color, rank: 2 },
});
const YOUR_MOVE = Object.freeze({ word: bucketWord('yourMove', 'upper'), motif: 'check', color: STATUS_VISUALS.completed.color, quiet: true });
// Full your-move plates at once; later leads keep a chip so a day's finished
// work never buries the village.
const QUIET_FULL_MAX = 4;

const BEACON_STEP = 2;
// The two-row foot is inside the hit and reservation box, above BEACON_GAP.
const BEACON_SIZE = 24;
const BEACON_FOOT = 2;
// W5.4 — the beacon from 5 minutes: the 2× motif centred on a dark medallion
// whose one-pixel status ring keeps a one-pixel dark rim, filling the same
// 26 px box the 3× motif fills from 15 minutes.
const BEACON_RING_BOX = 26;
const BEACON_BIG_STEP = 3;
// The status cell's age notches: one 3×2 row per rung above the first,
// stacked up from the word's baseline, 3 px clear of the word.
const AGE_NOTCH_W = 3;
const BEACON_GAP = 2;          // head (or chevron) top → beacon bottom
const PLATE_H = 17;
const NOTCH_ROWS = 3;
const PLATE_GAP = 1;           // notch tip → beacon top
const WORD_PAD = 4;
const TEXT_PAD = 5;
const NAME_MAX = 132;
const REASON_MAX = 200;
const STACK_STEP = 20;
const EDGE_MARGIN = 8;
const GROUP_MIN = 3;
// Beacons this close (screen px, centre to centre) read as one knot of
// bodies: they share one group plate instead of a ladder of singles.
const GROUP_RADIUS = 96;
// A plate displaced further than this from its beacon is grouped instead —
// a long leader across other plates is ambiguous.
const LEADER_MAX = 24;
// Edge plates on one side whose anchors lie within this fraction of the
// edge length are one off-view cluster and share one plate.
const EDGE_CLUSTER_FRACTION = 0.25;
// Edge plates: the arrow cell in front of the status word (a 7×7 arrow plus
// a 4 px gap). Bottom docking sits at EDGE_MARGIN and lifts above any active
// `caption-band` reserved rect via clearReserved().
const EDGE_ARROW_CELL = 11;
const EDGE_ARROW_DOWN = Object.freeze(['..###..', '..###..', '..###..', '#######', '.#####.', '..###..', '...#...']);
const EDGE_SIDE_ORDER = Object.freeze(['top', 'bottom', 'left', 'right']);
const EDGE_MERGE_PAD = 32;
// Hysteresis and dwell on offscreen docking and T1 grouping so small walker
// jitter on a stationary camera never flickers plates or merges/splits pairs.
const HYSTERESIS_PX = 14;
const DWELL_MS = 500;
// Knot grid: two beacons in one cell are always within GROUP_RADIUS
// (63 px per axis, 90 px across), so a cell links as one unit.
const KNOT_CELL = 64;
const KNOT_CELL_COLS = 4096;
// Placement passes that settle one long leader each, as a calm scene needs.
// Later passes settle every remaining one together, and the last leaves any
// still-long leader drawn, so a storm never restarts once per agent.
const SETTLE_SINGLE_PASSES = 4;
const SETTLE_MAX_PASSES = 12;
// From this many action-needed agents in view, waits on the operator take
// their slots before the larger outage groups.
const STORM_MIN = 48;
const JUMP_COMMIT_PX = 64;
const STATE_PRUNE_MS = 5000;
// W5.6 off-frame tally tab: a walnut board as tall as a plate holding a 7×7
// arrow and the counts, sliding along its edge in TALLY_SLIDE steps to clear
// the T1 plates.
const TALLY_PAD = 5;
const TALLY_SLIDE = 24;
// UI-1 (Q4) — the tally speaks the shared words: a finished lead counts as
// your move and every other COMPLETED as idle, exactly as the top bar does.
const TALLY_WORDS = Object.freeze([
    statusWord(AgentStatus.WORKING, 'lower'),
    statusWord(AgentStatus.WAITING, 'lower'),
    bucketWord('yourMove', 'lower'),
    statusWord(AgentStatus.IDLE, 'lower'),
]);
// W4-A (§4.3) — the crest chip: rim 1, motif cell 4 + 8 + 4, text w, pad 4,
// rim 1. Departure Mono 11 px advances 7 px a glyph; a single always holds
// three glyph cells so its width never jumps as the age ticks.
const CHIP_MOTIF_CELL = 4 + 8 + 4;
const CHIP_TEXT_PAD = 4;
const CHIP_GLYPH_W = 7;
const CHIP_SINGLE_GLYPHS = 3;
const CHIP_FIXED_W = 1 + CHIP_MOTIF_CELL + CHIP_TEXT_PAD + 1;
// The age notch's column inside the motif cell: past the 4 px pad and the
// 8 px motif, one pixel clear of it, so the 3 px notch ends at the cell's
// last column, flush against the text cell's glyph side bearing.
const CHIP_NOTCH_X = 4 + 8 + 1;
export const CREST_CHIP = Object.freeze({
    height: PLATE_H,
    fixed: CHIP_FIXED_W,
    glyph: CHIP_GLYPH_W,
    single: CHIP_FIXED_W + CHIP_SINGLE_GLYPHS * CHIP_GLYPH_W,
    edgeArrow: EDGE_ARROW_CELL,
});

// The chip's width for `glyphs` text cells (22 + 7 per glyph).
export function crestChipWidth(glyphs) {
    return CHIP_FIXED_W + Math.max(0, glyphs | 0) * CHIP_GLYPH_W;
}

// The chip's age: whole seconds under a minute, then minutes, hours, days —
// never more than three glyphs (`45s`, `4m`, `12m`, `1h`, `3d`).
export function crestAgeText(ms) {
    if (!Number.isFinite(ms) || ms < 0) return '';
    const seconds = Math.floor(ms / 1000);
    if (seconds < 60) return `${seconds}s`;
    const minutes = Math.floor(seconds / 60);
    if (minutes < 60) return `${minutes}m`;
    const hours = Math.floor(minutes / 60);
    if (hours < 24) return `${hours}h`;
    return `${Math.min(99, Math.floor(hours / 24))}d`;
}

// A plate's identity for hover hand-back: its members' ids, sorted.
function attentionPlateKey(ids) {
    return [...(ids || [])].map(String).sort().join('\0');
}

export { isAttentionStatus } from '../../domain/services/StatusResolver.js';

function spriteName(sprite) {
    return String(sprite.agent?.name || sprite.agent?.displayName || '').trim() || 'Agent';
}

// Time in state. A wait is aged from the same anchor the SignalLedger (A key,
// sidebar) sorts by, so "oldest" means the same agent everywhere.
function statusSince(sprite) {
    const agent = sprite.agent;
    const since = agent?.status === AgentStatus.WAITING_ON_USER || isYourMove(agent)
        ? waitAnchor(agent) || Number(agent?.statusSince)
        : Number(agent?.statusSince);
    return Number.isFinite(since) && since > 0 ? since : null;
}

// Ages format from the shared 1 Hz tick (`elapsedTickNow`), the same clock
// the sidebar and the call card patch from, so a plate never reads a second
// ahead of the card beside it.
function ageText(since, now) {
    return since ? formatElapsed(Math.max(0, now - since)) : '';
}

function rectsOverlap(a, b, pad = 0) {
    return a.left < b.right + pad && a.right + pad > b.left && a.top < b.bottom + pad && a.bottom + pad > b.top;
}

// The ladder rung a mark shows for an age anchored at `since` (null: unknown).
function ageTier(since, now) {
    return since ? waitAgeTier(Math.max(0, now - since)) : null;
}

// The drawn box also drives hit testing, docking and the plate's leader.
function beaconForm(tier) {
    if (tier >= 3) return { size: 8 * BEACON_BIG_STEP + 2, step: BEACON_BIG_STEP, ring: false };
    if (tier === 2) return { size: BEACON_RING_BOX, step: BEACON_STEP, ring: true };
    return { size: BEACON_SIZE, step: BEACON_STEP, ring: false };
}

// Notch rows a status cell carries for a rung: one per rung above the first.
function notchRows(tier) {
    return tier > 0 ? tier : 0;
}

// Preallocated cluster-ID buffer for allocation-free sweep-line union-find.
let clusterIdScratch = new Int32Array(64);
function ensureClusterIdScratch(count) {
    if (count <= clusterIdScratch.length) return clusterIdScratch;
    let next = clusterIdScratch.length;
    while (next < count) next *= 2;
    clusterIdScratch = new Int32Array(next);
    return clusterIdScratch;
}

function plateWidths(ctx, word, text, tier = null) {
    // W5-C — O(1) precomputed status word cell width via SlotAuction lookup
    // (zero per-frame measureText): 8 px a glyph, the display face's advance.
    const wordCell = getAttentionWordWidth(word, notchRows(tier));
    ctx.font = WORLD_BODY_FONT_11;
    const textCell = (typeof ctx?.measureText === 'function'
        ? measureLabelText(ctx, text)
        : String(text || '').length * CHIP_GLYPH_W) + TEXT_PAD * 2;
    return { wordCell, textCell, width: 1 + wordCell + textCell + 1 };
}

function ensureState(state) {
    if (!state) return null;
    if (!state.sides) state.sides = new Map();
    if (!state.tallySides) state.tallySides = new Map();
    if (!state.pairNear) state.pairNear = new Map();
    if (!state.knotOf) state.knotOf = new Map();
    if (!state.componentGrouped) state.componentGrouped = new Map();
    if (!state.edgePair) state.edgePair = new Map();
    if (!state.plateSlots) state.plateSlots = new Map();
    if (!state.hoverHold) state.hoverHold = new Map();
    if (!state.plateForms) state.plateForms = new Map();
    return state;
}

function pruneState(state, clock) {
    if (!state) return;
    if (clock - (state._lastPrune || 0) < STATE_PRUNE_MS) return;
    state._lastPrune = clock;
    const cutoff = clock - STATE_PRUNE_MS;
    for (const map of [state.sides, state.tallySides, state.pairNear, state.knotOf, state.componentGrouped, state.edgePair, state.plateSlots, state.hoverHold, state.plateForms]) {
        for (const [key, entry] of map) {
            if ((entry.seenAt ?? -Infinity) < cutoff) map.delete(key);
        }
    }
}

function stabilizeBool(map, key, raw, clock) {
    if (!map || !key) return raw;
    const entry = map.get(key);
    if (!entry) {
        map.set(key, { value: raw, pending: null, pendingSince: 0, seenAt: clock });
        return raw;
    }
    entry.seenAt = clock;
    if (raw === entry.value) {
        entry.pending = null;
        entry.pendingSince = 0;
        return entry.value;
    }
    if (entry.pending !== raw) {
        entry.pending = raw;
        entry.pendingSince = clock;
        return entry.value;
    }
    if (clock - entry.pendingSince >= DWELL_MS) {
        entry.value = raw;
        entry.pending = null;
        entry.pendingSince = 0;
    }
    return entry.value;
}

function stabilizeSide(map, id, over, inReserved, inReservedExpanded, rawSide, clock) {
    if (!map || !id) return rawSide;
    const entry = map.get(id);
    if (!entry) {
        map.set(id, { side: rawSide, pending: undefined, pendingSince: 0, seenAt: clock });
        return rawSide;
    }
    entry.seenAt = clock;
    let desired = rawSide;
    if (entry.side !== null) {
        if (rawSide === null) {
            const maxOver = Math.max(over.top, over.bottom, over.left, over.right);
            if (maxOver > -HYSTERESIS_PX || inReservedExpanded) desired = entry.side;
        } else if (rawSide !== entry.side) {
            const prevOver = over[entry.side] ?? 0;
            if ((over[rawSide] ?? 0) <= prevOver + HYSTERESIS_PX) desired = entry.side;
        }
    }
    if (desired === entry.side) {
        entry.pending = undefined;
        entry.pendingSince = 0;
        return entry.side;
    }
    // Large camera jumps commit at once instead of lagging by DWELL_MS.
    const maxOver = Math.max(over.top, over.bottom, over.left, over.right);
    const bigJump = (desired !== null && (over[desired] ?? 0) > JUMP_COMMIT_PX)
        || (entry.side !== null && desired === null && maxOver < -JUMP_COMMIT_PX && !inReserved);
    if (bigJump) {
        entry.side = desired;
        entry.pending = undefined;
        entry.pendingSince = 0;
        return entry.side;
    }
    if (entry.pending !== desired) {
        entry.pending = desired;
        entry.pendingSince = clock;
        return entry.side;
    }
    if (clock - entry.pendingSince >= DWELL_MS) {
        entry.side = desired;
        entry.pending = undefined;
        entry.pendingSince = 0;
    }
    return entry.side;
}

function pairKeyFor(aId, bId) {
    return aId < bId ? `${aId}\0${bId}` : `${bId}\0${aId}`;
}

function componentKeyFor(members) {
    return members.map(item => item.id).sort().join('\0');
}

/**
 * Screen-space layout of every action-needed agent, then of the leads whose
 * next move is the owner's (`quiet` plates). An action-needed agent whose beacon
 * would not be fully in view is not clamped onto the frame: it gets an edge
 * plate docked on the side it lies beyond, with an arrow pointing there.
 * Edge plates on one side that would collide merge into one exact group.
 * V8 — `reserved` rects (chrome over the world, e.g. the World dock, in the
 * same canvas CSS px) are occluded screen: a beacon under one counts as
 * beyond the top edge, and no plate rect ever intersects one.
 * W5.6 — `tallies` are the off-frame walnut tabs, one per side holding at
 * least one live silent agent wholly beyond the frame.
 * @returns {{ plates: object[], beacons: object[], tallies: object[], count: number, offscreen: number }}
 */
export function layoutAttentionPlates(ctx, {
    sprites,
    camera,
    viewport,
    reserved = null,
    avoid = null,
    state = null,
    dwellNow = null,
    now = elapsedTickNow(),
    // W4-A (§4.3) — what returns the full plate. Hover and selection also
    // read the sprites' own `hovered` / `selected` flags.
    hoveredAgentId = null,
    hoveredAttentionKey = null,
    selectedAgentId = null,
    attentionHold = false,
    readMode = false,
    theatreMode = false,
    glassScreen = null,
    compact = true,
    occupancyGrid = null,
} = {}) {
    const layout = { plates: [], beacons: [], tallies: [], count: 0, offscreen: 0, theatre: Boolean(theatreMode) };
    if (!ctx || !camera?.worldToScreen || !viewport?.width) return layout;
    if (reserved?.length) viewport = { ...viewport, reserved };
    const mem = ensureState(state);
    const clock = Number.isFinite(dwellNow) ? dwellNow : now;
    const tallyAvoid = avoid?.length ? avoid : [];
    const items = [];
    const edgeItems = [];
    const silent = [];
    const quietItems = [];
    for (const sprite of sprites || []) {
        const status = sprite?.agent?.status;
        const kind = KIND[status] || (isYourMove(sprite?.agent) ? YOUR_MOVE : null);
        if (sprite?.isArrivalPending?.() || sprite?.agent?.isDeparted || sprite?._archiveAnim) continue;
        if (!sprite?.agent || !Number.isFinite(sprite.x) || !Number.isFinite(sprite.y)) continue;
        const head = kind && sprite.attentionHead
            ? sprite.attentionHead(ctx, camera)
            : camera.worldToScreen(sprite.x, sprite._labelTopY && sprite._headTopY
                ? sprite._labelTopY(sprite._headTopY()) : sprite.y - 64);
        if (!kind || kind.quiet) {
            const tally = offFrameTallyItem(sprite, head, camera, viewport, mem?.tallySides, clock);
            if (tally) silent.push(tally);
            if (tally || !kind || theatreMode) continue;
        }
        const x = Math.round(head.x);
        const beaconBottom = Math.round(head.y) - BEACON_GAP;
        const since = statusSince(sprite);
        const tier = kind.quiet ? null : ageTier(since, now);
        const form = beaconForm(tier);
        const beacon = {
            kind,
            step: form.step,
            ring: form.ring,
            left: x - form.size / 2,
            top: beaconBottom - form.size,
            right: x + form.size / 2,
            bottom: beaconBottom,
        };
        const item = {
            sprite,
            kind,
            x,
            y: Math.round(head.y),
            beacon,
            since,
            tier,
            name: spriteName(sprite),
            id: String(sprite.agent?.id || ''),
            // 7.2 — holds a place in the Command queue (a line slot or, for the
            // 13th onward, the plaza overflow).
            queued: sprite.visitRole === 'queue',
            hovered: sprite.hovered === true,
            selected: sprite.selected === true,
        };
        beacon.id = item.id;
        if (kind.quiet) {
            quietItems.push(item);
            continue;
        }
        const side = offscreenSide(beacon, head.y, viewport, mem?.sides, item.id, clock);
        if (side) {
            item.side = side;
            edgeItems.push(item);
        } else {
            items.push(item);
        }
    }
    layout.count = items.length + edgeItems.length;
    layout.offscreen = edgeItems.length;
    if (!layout.count && !quietItems.length) {
        layout.tallies = theatreMode ? [] : layoutTallies(ctx, silent, viewport, tallyAvoid);
        pruneState(mem, clock);
        return layout;
    }

    // Oldest first: it keeps the natural slot; unknown ages sort last.
    const byAge = (a, b) => ((a.since ?? Infinity) - (b.since ?? Infinity)) || a.id.localeCompare(b.id);
    items.sort(byAge);
    edgeItems.sort(byAge);
    quietItems.sort(byAge);

    // §4.3 — a hovered (pointer on plate, beacon or body), selected, `A`-held
    // or READ plate never shrinks to a chip; a hover holds it DWELL_MS after
    // the pointer leaves so a widening plate cannot flicker under a resting
    // pointer.
    const hoverIds = new Set();
    if (hoveredAgentId != null && hoveredAgentId !== '') hoverIds.add(String(hoveredAgentId));
    if (hoveredAttentionKey != null && hoveredAttentionKey !== '') {
        for (const id of String(hoveredAttentionKey).split('\0')) if (id) hoverIds.add(id);
    }
    const selectedId = selectedAgentId != null && selectedAgentId !== '' ? String(selectedAgentId) : null;
    for (const item of [...items, ...edgeItems, ...quietItems]) {
        const { quiet, word } = item.kind;
        const name = fitName(ctx, item.name);
        // A quiet age changes once a minute: nothing ticks beside a calm mark.
        item.age = quiet ? (item.since ? formatWaitAge(now - item.since) : '') : ageText(item.since, now);
        let hovered = item.hovered || hoverIds.has(item.id);
        if (mem && item.id) {
            if (hovered) mem.hoverHold.set(item.id, { at: clock, seenAt: clock });
            else {
                const held = mem.hoverHold.get(item.id);
                if (held && clock - held.at < DWELL_MS) hovered = true;
            }
        }
        item.hovered = hovered;
        item.full = !compact || Boolean(attentionHold && !quiet) || Boolean(readMode) || hovered
            || item.selected || (selectedId !== null && item.id === selectedId);
        const reason = quiet ? null : waitReasonLabel(item.sprite.agent);
        const named = fullForm(ctx, word, name, item.age, item.tier);
        item.widths = named.widths;
        item.forms = [named];
        if (reason) {
            ctx.font = WORLD_BODY_FONT_11;
            item.forms.unshift(fullForm(ctx, word, `${name} · ${fitLabelText(ctx, reason, REASON_MAX)}`, item.age, item.tier));
        }
        if (!item.full) item.forms.push(chipForm(item.forms[0], crestAgeText(item.since != null ? now - item.since : NaN), CHIP_SINGLE_GLYPHS));
    }

    // Edge plates are placed first: their slots are fixed by the frame, and
    // the in-view plates then avoid them.
    const placed = [];
    for (const plate of layoutEdgePlates(ctx, edgeItems, viewport, byAge, mem?.edgePair, clock)) {
        placed.push(plate);
        layout.plates.push(plate);
    }

    for (const item of items) {
        item.tip = item.beacon.top - PLATE_GAP;
        item.natural = naturalRect(item.x, item.tip, item.widths.width);
        layout.beacons.push(item.beacon);
    }
    layout.plates.push(...placeKnots(ctx, items, placed, layout.beacons, viewport, byAge, mem, clock, occupancyGrid));
    // Your move yields to every urgent plate, and points at the head itself.
    for (const item of quietItems) {
        item.tip = item.beacon.bottom;
        item.natural = naturalRect(item.x, item.tip, item.widths.width);
    }
    layout.plates.push(...placeKnots(ctx, quietItems, [...layout.plates], layout.beacons, viewport, byAge, mem, clock, occupancyGrid));
    if (occupancyGrid) reserveAttentionLayoutInGrid(occupancyGrid, layout);
    layout.tallies = theatreMode ? [] : layoutTallies(ctx, silent, viewport, [...layout.plates, ...layout.beacons, ...tallyAvoid]);
    if (glassScreen && Number.isFinite(glassScreen.cx) && Number.isFinite(glassScreen.cy)) {
        layout.glassScreen = { cx: glassScreen.cx, cy: glassScreen.cy };
        markGlassTwins(layout, [...items, ...edgeItems, ...quietItems], glassScreen, viewport);
    }
    pruneState(mem, clock);
    return layout;
}

// Rects bucketed on a coarse screen grid, so a slot test reads its neighbours
// and not every plate and beacon in the storm.
const INDEX_CELL = 128;
class RectIndex {
    constructor() {
        this.buckets = new Map();
        this.query = 0;
    }

    add(rect, weight, pad) {
        const entry = { rect, weight, pad, seen: 0 };
        const x1 = Math.floor((rect.right + pad) / INDEX_CELL);
        const y1 = Math.floor((rect.bottom + pad) / INDEX_CELL);
        for (let x = Math.floor((rect.left - pad) / INDEX_CELL); x <= x1; x++) {
            for (let y = Math.floor((rect.top - pad) / INDEX_CELL); y <= y1; y++) {
                const key = x * KNOT_CELL_COLS + y;
                const bucket = this.buckets.get(key);
                if (bucket) bucket.push(entry);
                else this.buckets.set(key, [entry]);
            }
        }
    }

    // The summed weight of the rects `rect` touches; stops counting once it
    // reaches `limit`.
    hits(rect, limit = Infinity) {
        const query = ++this.query;
        const x1 = Math.floor(rect.right / INDEX_CELL);
        const y1 = Math.floor(rect.bottom / INDEX_CELL);
        let sum = 0;
        for (let x = Math.floor(rect.left / INDEX_CELL); x <= x1; x++) {
            for (let y = Math.floor(rect.top / INDEX_CELL); y <= y1; y++) {
                const bucket = this.buckets.get(x * KNOT_CELL_COLS + y);
                if (!bucket) continue;
                for (const entry of bucket) {
                    if (entry.seen === query) continue;
                    entry.seen = query;
                    if (!rectsOverlap(rect, entry.rect, entry.pad)) continue;
                    sum += entry.weight;
                    if (sum >= limit) return sum;
                }
            }
        }
        return sum;
    }
}

function findRoot(parent, index) {
    while (parent[index] !== index) index = parent[index] = parent[parent[index]];
    return index;
}

// The knots of `items` under hysteresis and dwell, as cluster ids in item
// order. `mem.pairNear` keeps only the links that hold knots together (at most
// one per item) or are waiting out their dwell. `mem.knotOf` keeps each
// agent's last knot, which stands in for every pair not stored:
//   - an agent not seen before links to its neighbours at once;
//   - two agents of one knot stay linked within the wider hysteresis reach, so
//     losing one link hands over to the next with no dwell;
//   - two agents of different knots were apart, so nearness must last DWELL_MS.
function clusterStatefulKnots(items, mem, clock, clusterIds) {
    const n = items.length;
    const links = mem.pairNear;
    const parent = new Int32Array(n);   // knots as drawn this frame
    const soft = new Int32Array(n);     // the same, plus links still in dwell
    const known = new Int32Array(n);    // last knot, -1 when first seen
    const indexOf = new Map();
    const firstQueued = new Map();
    let reach = 0;
    for (let i = 0; i < n; i++) {
        const item = items[i];
        parent[i] = soft[i] = i;
        const last = mem.knotOf.get(item.id);
        known[i] = last && last.kind === item.kind ? last.knot : -1;
        indexOf.set(item.id, i);
        reach = Math.max(reach, item.natural.right - item.natural.left);
    }
    const join = (a, b) => {
        parent[findRoot(parent, b)] = findRoot(parent, a);
        soft[findRoot(soft, b)] = findRoot(soft, a);
    };
    const near = (a, b, held) => beaconsNear(a, b, held ? GROUP_RADIUS + HYSTERESIS_PX : GROUP_RADIUS)
        || rectsOverlap(a.natural, b.natural, held ? 2 + HYSTERESIS_PX : 2);

    for (let i = 0; i < n; i++) {
        if (!items[i].queued) continue;
        const first = firstQueued.get(items[i].kind);
        if (first === undefined) firstQueued.set(items[i].kind, i);
        else join(first, i);
    }

    // Stored links: the ones still near, then the ones waiting to join. A link
    // inside an existing knot is redundant and is dropped.
    const lost = [];
    const waiting = [];
    for (const [key, link] of links) {
        const i = indexOf.get(link.a);
        const j = indexOf.get(link.b);
        if (i === undefined || j === undefined || items[i].kind !== items[j].kind) continue;
        link.seenAt = clock;
        const isNear = near(items[i], items[j], link.value);
        if (!link.value) {
            if (isNear) waiting.push(key, link, i, j);
            else links.delete(key);
        } else if (!isNear) {
            lost.push(key, link, i, j);
        } else if (findRoot(parent, i) === findRoot(parent, j)) {
            links.delete(key);
        } else {
            link.pending = null;
            join(i, j);
        }
    }
    for (let w = 0; w < waiting.length; w += 4) {
        const link = waiting[w + 1];
        const i = waiting[w + 2];
        const j = waiting[w + 3];
        if (findRoot(soft, i) === findRoot(soft, j)) links.delete(waiting[w]);
        else if (clock - link.pendingSince >= DWELL_MS) {
            link.value = true;
            link.pending = null;
            join(i, j);
        } else soft[findRoot(soft, j)] = findRoot(soft, i);
    }

    const link = (i, j) => {
        if (i === j || findRoot(parent, i) === findRoot(parent, j)) return;
        const held = known[i] >= 0 && known[i] === known[j];
        const commit = held || known[i] < 0 || known[j] < 0;
        if (!commit && findRoot(soft, i) === findRoot(soft, j)) return;
        if (!near(items[i], items[j], held)) return;
        const a = items[i].id;
        const b = items[j].id;
        links.set(pairKeyFor(a, b), { a, b, value: commit, pending: commit ? null : true, pendingSince: clock, seenAt: clock });
        if (commit) join(i, j);
        else soft[findRoot(soft, j)] = findRoot(soft, i);
    };

    // Discovery, one kind at a time: link inside each cell, then between the
    // cells a radius or a pair of wide plates can span.
    const cellsByKind = new Map();
    for (let i = 0; i < n; i++) {
        const item = items[i];
        let cells = cellsByKind.get(item.kind);
        if (!cells) cellsByKind.set(item.kind, cells = new Map());
        const col = Math.floor(item.x / KNOT_CELL);
        const row = Math.floor(item.y / KNOT_CELL);
        const key = row * KNOT_CELL_COLS + col;
        const cell = cells.get(key);
        if (cell) cell.members.push(i);
        else cells.set(key, { col, row, members: [i] });
    }
    // `item.y` and the plate row differ by the beacon's size step (2 px), so a
    // plate overlap never reaches past the next row; the radius spans two.
    const radiusSpan = Math.ceil((GROUP_RADIUS + HYSTERESIS_PX) / KNOT_CELL);
    const plateSpan = Math.max(radiusSpan, Math.ceil((reach + 2 + HYSTERESIS_PX) / KNOT_CELL));
    const oneKnot = (cell) => {
        const root = findRoot(parent, cell.members[0]);
        for (const i of cell.members) if (findRoot(parent, i) !== root) return -1;
        return root;
    };
    for (const cells of cellsByKind.values()) {
        for (const { members } of cells.values()) {
            if (members.length < 2) continue;
            // Every pair here is near. One representative per last knot, plus
            // a first-seen agent when there is one, reaches them all.
            const firstNew = members.find(i => known[i] < 0) ?? members[0];
            const byKnot = new Map();
            for (const i of members) {
                link(firstNew, i);
                link(members[0], i);
                if (known[i] < 0) continue;
                if (byKnot.has(known[i])) link(byKnot.get(known[i]), i);
                else byKnot.set(known[i], i);
            }
        }
        for (const cell of cells.values()) {
            for (let dr = 0; dr <= radiusSpan; dr++) {
                const span = dr <= 1 ? plateSpan : radiusSpan;
                for (let dc = dr ? -span : 1; dc <= span; dc++) {
                    const other = cells.get((cell.row + dr) * KNOT_CELL_COLS + cell.col + dc);
                    if (!other) continue;
                    const root = oneKnot(cell);
                    const otherRoot = oneKnot(other);
                    if (root >= 0 && root === otherRoot) continue;
                    const whole = root >= 0 && otherRoot >= 0;
                    search:
                    for (const i of cell.members) {
                        for (const j of other.members) {
                            link(i, j);
                            if (whole && findRoot(parent, i) === findRoot(parent, j)) break search;
                        }
                    }
                }
            }
        }
    }

    // Links out of reach that nothing replaced hold for their dwell.
    for (let l = 0; l < lost.length; l += 4) {
        const held = lost[l + 1];
        const i = lost[l + 2];
        const j = lost[l + 3];
        if (findRoot(parent, i) === findRoot(parent, j)) {
            links.delete(lost[l]);
            continue;
        }
        if (held.pending !== false) {
            held.pending = false;
            held.pendingSince = clock;
        } else if (clock - held.pendingSince >= DWELL_MS) {
            links.delete(lost[l]);
            continue;
        }
        join(i, j);
    }

    const idOfRoot = new Int32Array(n).fill(-1);
    const base = mem.knotSeq || 0;
    let count = 0;
    for (let i = 0; i < n; i++) {
        const root = findRoot(parent, i);
        if (idOfRoot[root] < 0) idOfRoot[root] = count++;
        clusterIds[i] = idOfRoot[root];
        const last = mem.knotOf.get(items[i].id);
        if (last) {
            last.kind = items[i].kind;
            last.knot = base + clusterIds[i];
            last.seenAt = clock;
        } else mem.knotOf.set(items[i].id, { kind: items[i].kind, knot: base + clusterIds[i], seenAt: clock });
    }
    // Ids never repeat, so agents last seen in different frames never match.
    mem.knotSeq = base + count;
    return count;
}

// The plates of one urgency class, grouped into knots and placed clear of
// `placed`.
function placeKnots(ctx, items, placed, beacons, viewport, byAge, mem, clock, occupancyGrid) {
    if (!items.length) return [];
    // Collapse: union same-kind items whose natural plates collide or whose
    // beacons stand within GROUP_RADIUS; components of three or more become
    // one group plate. Every petitioner holding a place in the Command queue
    // is one knot however far the plaza overflow stands from the line (7.2),
    // so the group carries the exact total. Kinds never mix, so a group word
    // is always true of every member it counts.
    const clusterIds = ensureClusterIdScratch(items.length);
    const clusterCount = mem
        ? clusterStatefulKnots(items, mem, clock, clusterIds)
        // W5-C — stateless path: allocation-free X sweep-line union-find.
        : clusterAttentionBeacons(items, items.length, clusterIds, GROUP_RADIUS);
    let components = Array.from({ length: clusterCount }, () => ({ members: [], grouped: false, requests: null }));
    const componentOf = new Map();
    items.forEach((item, i) => {
        const component = components[clusterIds[i]];
        component.members.push(item);
        componentOf.set(item.id, component);
    });
    for (const component of components) component.grouped = component.members.length >= GROUP_MIN;

    // Everything that stands still while these plates settle.
    const field = { fixed: new RectIndex(), viewport, occupancyGrid, storm: items.length >= STORM_MIN };
    for (const plate of placed) field.fixed.add(plate.rect, 2, 2);
    for (const beacon of beacons) field.fixed.add(beacon, 1, 1);

    // Place, then group any plate whose leader would run longer than
    // LEADER_MAX: a pair becomes an exact group of two; a lone plate or a
    // group joins its nearest same-kind neighbour. With hysteresis/dwell
    // state, a pair that previously collapsed via LEADER_MAX holds grouped
    // until ungrouped placement stays well inside LEADER_MAX - HYSTERESIS_PX
    // for DWELL_MS, and an ungrouped pair resists brief 1-frame LEADER_MAX
    // crossings for DWELL_MS.
    const heldApart = new Set();
    if (mem) {
        const pairs = components.filter(component => component.members.length > 1 && !component.grouped);
        if (pairs.length) {
            const longest = new Map();
            for (const plate of placeComponents(ctx, components, field, null, clock)) {
                const component = componentOf.get(plate.ids[0]);
                longest.set(component, Math.max(longest.get(component) ?? 0, leaderLength(plate)));
            }
            for (const component of pairs) {
                const key = componentKeyFor(component.members);
                const limit = mem.componentGrouped.get(key)?.value ? Math.max(0, LEADER_MAX - HYSTERESIS_PX) : LEADER_MAX;
                component.grouped = stabilizeBool(mem.componentGrouped, key, longest.get(component) > limit, clock);
                component.requests = null;
                if (!component.grouped) heldApart.add(component);
            }
        }
    }
    let placedPlates = [];
    for (let pass = 0; ; pass++) {
        placedPlates = placeComponents(ctx, components, field, mem, clock);
        if (pass >= SETTLE_MAX_PASSES) break;
        const touched = new Set();
        for (const plate of placedPlates) {
            if (leaderLength(plate) <= LEADER_MAX) continue;
            const component = componentOf.get(plate.ids[0]);
            if (touched.has(component)) continue;
            if (!component.grouped && component.members.length > 1) {
                if (heldApart.has(component)) continue;
                component.grouped = true;
                component.requests = null;
                touched.add(component);
            } else {
                const nearest = nearestComponent(component, items, componentOf);
                if (!nearest) continue;
                const { a, b } = nearest;
                const neighbour = componentOf.get(b.id);
                if (mem) mem.pairNear.set(pairKeyFor(a.id, b.id), { a: a.id, b: b.id, value: true, pending: null, pendingSince: 0, seenAt: clock });
                for (const item of component.members) componentOf.set(item.id, neighbour);
                neighbour.members = mergeSorted(neighbour.members, component.members, byAge);
                neighbour.grouped = true;
                neighbour.requests = null;
                component.members = [];
                touched.add(component).add(neighbour);
            }
            if (pass < SETTLE_SINGLE_PASSES) break;
        }
        if (!touched.size) break;
        components = components.filter(component => component.members.length);
    }
    return placedPlates;
}

function mergeSorted(a, b, compare) {
    const out = [];
    let i = 0;
    let j = 0;
    while (i < a.length && j < b.length) out.push(compare(a[i], b[j]) <= 0 ? a[i++] : b[j++]);
    while (i < a.length) out.push(a[i++]);
    while (j < b.length) out.push(b[j++]);
    return out;
}

// §4.7 — a plate whose anchor The Glass covers carries `glass`: its full
// plate on the drawn plate's rows (a chip's twin widened about its centre,
// an edge chip's re-docked), which the clipped Glass pass draws. A plate
// already drawn full in the resting pass needs no twin unless Layer 0 drew
// only its beacon.
function markGlassTwins(layout, items, glassScreen, viewport) {
    const byId = new Map(items.map(item => [item.id, item]));
    for (const plate of layout.plates) {
        let covered;
        if (plate.side) {
            const r = plate.rect;
            covered = inGlass(glassScreen.cx, glassScreen.cy, (r.left + r.right) / 2, (r.top + r.bottom) / 2);
        } else {
            covered = plate.ids.some(id => {
                const item = byId.get(id);
                return item && inGlass(glassScreen.cx, glassScreen.cy, item.x, item.y);
            });
        }
        if (!covered) continue;
        if (!plate.compact && !layout.theatre) continue;
        plate.glass = fullTwin(plate, viewport);
    }
}

function fullTwin(plate, viewport) {
    const width = plate.widths.width;
    const r = plate.rect;
    let left;
    if (plate.side === 'left') left = r.left;
    else if (plate.side === 'right') left = r.right - width;
    else left = Math.round((r.left + r.right) / 2 - width / 2);
    left = clampNumber(left, EDGE_MARGIN, viewport.width - EDGE_MARGIN - width);
    return { ...plate, compact: false, glass: null, rect: { left, top: r.top, right: left + width, bottom: r.bottom } };
}

// The plate drawn width: the chip's when compact, else the full plate's.
function drawnWidth(plate) {
    return plate.compact ? plate.chip.width : plate.widths.width;
}

// Twins paint over the resting plates and can overlap one another. Match the
// drawn clip, and reject stale hits if the live lens moved or closed between frames.
function plateAt(layout, x, y, glass) {
    const { plates = [], glassScreen } = layout;
    if (glassScreen && inGlass(glassScreen.cx, glassScreen.cy, x, y) && (!glass || glass.inLens(x, y))) {
        for (let i = plates.length - 1; i >= 0; i--) {
            const twin = plates[i].glass;
            const r = twin?.rect;
            if (r && x >= r.left && x < r.right && y >= r.top && y < r.bottom + (twin.side ? 0 : NOTCH_ROWS)) return plates[i];
        }
    }
    if (layout.theatre) return null;
    for (const plate of plates) {
        const r = plate.rect;
        if (r && x >= r.left && x < r.right && y >= r.top && y < r.bottom + (plate.side ? 0 : NOTCH_ROWS)) return plate;
    }
    return null;
}

function beaconIdAt(layout, x, y) {
    for (const beacon of layout.beacons || []) {
        if (beacon.id && x >= beacon.left && x < beacon.right && y >= beacon.top && y < beacon.bottom) return beacon.id;
    }
    return null;
}

/**
 * The attention key under a screen point (CSS px): the plate (chip or full)
 * whose rect holds it, else the beacon's agent, else null. Hand it back as
 * `hoveredAttentionKey` on the next layout to bring the full plate.
 */
export function attentionKeyAt(layout, x, y, glass = null) {
    if (!layout || !Number.isFinite(x) || !Number.isFinite(y)) return null;
    const plate = plateAt(layout, x, y, glass);
    return plate ? plate.key || attentionPlateKey(plate.ids) : beaconIdAt(layout, x, y);
}

/**
 * The agent a click at that point opens, or null. Plate members are ordered
 * longest-waiting first, so a shared plate opens its oldest.
 */
export function attentionAgentAt(layout, x, y, glass = null) {
    if (!layout || !Number.isFinite(x) || !Number.isFinite(y)) return null;
    return plateAt(layout, x, y, glass)?.ids[0] || beaconIdAt(layout, x, y);
}

// W5.6 — a silent agent wholly beyond the frame: the side it lies beyond
// (largest overshoot of its head-to-feet column, like `offscreenSide`) and its
// live status. Null while any part of the body is in view.
function offFrameTallyItem(sprite, head, camera, viewport, sideState = null, clock = 0) {
    const feet = camera.worldToScreen(sprite.x, sprite.y);
    const top = Math.min(head.y, feet.y);
    const bottom = Math.max(head.y, feet.y);
    const over = {
        top: -bottom,
        bottom: top - viewport.height,
        left: -(feet.x + 8),
        right: feet.x - 8 - viewport.width,
    };
    let rawSide = null;
    let best = 0;
    for (const key of EDGE_SIDE_ORDER) {
        if (over[key] > best) {
            best = over[key];
            rawSide = key;
        }
    }
    const id = String(sprite.agent?.id || '');
    const side = stabilizeSide(sideState, id, over, false, false, rawSide, clock);
    if (!side) return null;
    return { side, agent: sprite.agent, x: feet.x, y: (top + bottom) / 2 };
}

// The exact per-word count text of one side's agents, in a fixed order; every
// silent agent has a word, so the parts always sum to the members.
export function offFrameTallyText(agents) {
    const counts = new Map();
    for (const agent of agents) {
        const word = agentStatusWord(agent, 'lower');
        counts.set(word, (counts.get(word) || 0) + 1);
    }
    const parts = [];
    for (const word of TALLY_WORDS) {
        const count = counts.get(word);
        if (count) parts.push(`${count} ${word}`);
    }
    return parts.join(' · ');
}

// One tab per side, docked like an edge plate at the members' mean position
// along that edge, then slid in TALLY_SLIDE steps (nearest first) until it
// clears every T1 plate and beacon, every earlier tab and reserved chrome.
// No clear slot: the tab gives way and is not drawn.
function layoutTallies(ctx, silent, viewport, taken) {
    const tabs = [];
    if (!silent.length) return tabs;
    ctx.font = WORLD_BODY_FONT_11;
    for (const side of EDGE_SIDE_ORDER) {
        const horizontal = side === 'top' || side === 'bottom';
        const members = silent.filter(item => item.side === side);
        if (!members.length) continue;
        let sumX = 0;
        let sumY = 0;
        for (const item of members) {
            sumX += item.x;
            sumY += item.y;
        }
        const text = offFrameTallyText(members.map(item => item.agent));
        const width = 1 + TALLY_PAD + 7 + TALLY_PAD + 1 + TALLY_PAD + measureLabelText(ctx, text) + TALLY_PAD + 1;
        const anchorX = sumX / members.length;
        const anchorY = sumY / members.length;
        const reach = Math.ceil((horizontal ? viewport.width : viewport.height) / TALLY_SLIDE);
        let rect = null;
        for (let step = 0; step <= reach * 2 && !rect; step++) {
            const shift = (step % 2 ? 1 : -1) * Math.ceil(step / 2) * TALLY_SLIDE;
            const candidate = edgeRect(side, anchorX + (horizontal ? shift : 0), anchorY + (horizontal ? 0 : shift), width, viewport);
            if (candidate.left < 0 || candidate.top < 0 || candidate.right > viewport.width || candidate.bottom > viewport.height) continue;
            if (taken.some(other => rectsOverlap(candidate, other.rect || other, 4))) continue;
            if (tabs.some(tab => rectsOverlap(candidate, tab.rect, 4))) continue;
            if (viewport.reserved?.some(chrome => rectsOverlap(candidate, chrome, 2))) continue;
            rect = candidate;
        }
        if (rect) tabs.push({ side, text, members: members.length, rect });
    }
    return tabs;
}

function beaconsNear(a, b, radius = GROUP_RADIUS) {
    const dx = a.x - b.x;
    const dy = a.y - b.y;
    return dx * dx + dy * dy <= radius * radius;
}

// The closest pair between `component` and any other knot of its kind.
function nearestComponent(component, items, componentOf) {
    const { kind } = component.members[0];
    let best = null;
    let bestDistance = Infinity;
    for (const b of items) {
        if (b.kind !== kind || componentOf.get(b.id) === component) continue;
        for (const a of component.members) {
            const distance = (a.x - b.x) ** 2 + (a.y - b.y) ** 2;
            if (distance < bestDistance) {
                bestDistance = distance;
                best = { a, b };
            }
        }
    }
    return best;
}

function placeComponents(ctx, components, field, mem = null, clock = 0) {
    const requests = [];
    for (const component of components) {
        component.requests ||= component.grouped
            ? [groupPlate(ctx, component.members)]
            : component.members.map(singlePlate);
        requests.push(...component.requests);
    }
    // Groups first (they speak for the most agents), then oldest singles,
    // with stable id tie-breaking so order cannot swap frame to frame. In a
    // storm the waits on the operator go before every outage group.
    const operator = KIND[AgentStatus.WAITING_ON_USER].word;
    requests.sort((a, b) => (field.storm ? Number(b.word === operator) - Number(a.word === operator) : 0)
        || (b.members - a.members)
        || ((a.since ?? Infinity) - (b.since ?? Infinity))
        || String(a.ids[0] || '').localeCompare(String(b.ids[0] || '')));
    const out = [];
    const taken = new RectIndex();
    let quietFull = 0;
    for (const request of requests) {
        const plate = placeWidestForm(request, request.quiet && quietFull >= QUIET_FULL_MAX, field, taken, mem, clock);
        if (plate.quiet && !plate.compact) quietFull++;
        taken.add(plate.rect, 2, 2);
        out.push(plate);
    }
    return out;
}

// The first form (widest first) with a clear slot within LEADER_MAX, else the
// first with any clear slot, else the last. A plate shrinks at once and widens only after DWELL_MS, so a passing
// body never makes it flicker.
function placeWidestForm(request, chipOnly, field, taken, mem, clock) {
    const { forms } = request;
    const last = forms.length - 1;
    let index = last;
    if (!chipOnly) {
        let clear = -1;
        const near = forms.findIndex((form, i) => {
            const plate = placePlate({ ...request, ...form }, field, taken);
            if (plate.hits || drawnWidth(plate) > field.viewport.width - EDGE_MARGIN * 2) return false;
            if (clear < 0) clear = i;
            return leaderLength(plate) <= LEADER_MAX;
        });
        index = near >= 0 ? near : clear >= 0 ? clear : last;
    }
    const held = mem?.plateForms.get(request.key);
    if (held) {
        const wider = index < held.index && held.index <= last;
        if (wider && !request.hovered && clock - (held.widerSince ??= clock) < DWELL_MS) index = held.index;
        else held.widerSince = null;
        held.index = index;
        held.seenAt = clock;
    } else mem?.plateForms.set(request.key, { index, widerSince: null, seenAt: clock });
    return placePlate({ ...request, ...forms[index] }, field, taken, mem?.plateSlots, clock);
}

// Pixel length of the elbow drawLeader would draw for an in-view plate.
function leaderLength(plate) {
    const nx = notchX(plate);
    return Math.abs(plate.tip - (plate.rect.bottom + NOTCH_ROWS)) + Math.abs(plate.anchorX - nx);
}

// The side of the frame an agent lies beyond, or null when its whole beacon
// is in view. The largest overshoot wins at corners. A beacon under reserved
// chrome is not in view either: it docks on the top edge, below the chrome.
function offscreenSide(beacon, headY, viewport, sideState = null, id = '', clock = 0) {
    const over = {
        top: -beacon.top,
        bottom: headY - viewport.height,
        left: -beacon.left,
        right: beacon.right - viewport.width,
    };
    let rawSide = null;
    let best = 0;
    for (const key of EDGE_SIDE_ORDER) {
        if (over[key] > best) {
            best = over[key];
            rawSide = key;
        }
    }
    const inReserved = Boolean(viewport.reserved?.some(rect => rectsOverlap(beacon, rect, 0)));
    if (!rawSide && inReserved) rawSide = 'top';
    const inReservedExpanded = inReserved
        || Boolean(sideState && viewport.reserved?.some(rect => rectsOverlap(beacon, rect, HYSTERESIS_PX)));
    return stabilizeSide(sideState, id, over, inReserved, inReservedExpanded, rawSide, clock);
}

function clampNumber(value, min, max) {
    return Math.max(min, Math.min(Math.max(min, max), value));
}

// Move a plate rect off every reserved rect it touches: below chrome that
// hangs in the upper half of the frame, above chrome in the lower half.
function clearReserved(rect, viewport) {
    const height = rect.bottom - rect.top;
    const max = Math.max(EDGE_MARGIN, viewport.height - EDGE_MARGIN - height);
    const at = y => {
        const top = clampNumber(Math.round(y), EDGE_MARGIN, max);
        return { ...rect, top, bottom: top + height };
    };
    const clear = candidate => !viewport.reserved?.some(chrome => rectsOverlap(candidate, chrome, 2));
    const base = at(rect.top);
    if (clear(base)) return base;
    // Check both sides of each obstruction against *all* the chrome.
    let best = null;
    for (const chrome of viewport.reserved) {
        for (const y of [chrome.bottom + EDGE_MARGIN, chrome.top - EDGE_MARGIN - height]) {
            const candidate = at(y);
            if (clear(candidate) && (!best || Math.abs(y - rect.top) < Math.abs(best.top - rect.top))) best = candidate;
        }
    }
    return best || base;
}

// Plate rect docked on `side`, centred on the agent's projection along that
// edge. Side plates keep clear of the top/bottom bands and reserved chrome
// (including the active `caption-band` rect).
function edgeRect(side, x, y, width, viewport) {
    const W = viewport.width;
    const H = viewport.height;
    if (side === 'top' || side === 'bottom') {
        const left = clampNumber(Math.round(x - width / 2), EDGE_MARGIN, W - EDGE_MARGIN - width);
        const top = side === 'top' ? EDGE_MARGIN : H - EDGE_MARGIN - PLATE_H;
        return clearReserved({ left, top, right: left + width, bottom: top + PLATE_H }, viewport);
    }
    const bandTop = EDGE_MARGIN + PLATE_H + 4;
    const bandBottom = H - EDGE_MARGIN - PLATE_H - 4;
    const top = clampNumber(Math.round(y) - Math.floor(PLATE_H / 2), bandTop, bandBottom - PLATE_H);
    const left = side === 'left' ? EDGE_MARGIN : W - EDGE_MARGIN - width;
    return clearReserved({ left, top, right: left + width, bottom: top + PLATE_H }, viewport);
}

// An edge plate carries its direction inside the status cell — an arrow in
// front of the word — and has no notch, so it can never be read as a plate
// pointing at a body standing under it.
function edgePlate(ctx, members, side, viewport, byAge) {
    const ordered = [...members].sort(byAge);
    const base = ordered.length === 1 ? singlePlate(ordered[0]) : groupPlate(ctx, ordered);
    let sumY = 0;
    for (const item of ordered) sumY += item.y;
    const anchorY = Math.round(sumY / ordered.length);
    return dockEdge({ ...base, side, anchorY, wordOffset: EDGE_ARROW_CELL }, edgeForm(base.forms, viewport), viewport);
}

function edgeForm(forms, viewport) {
    const room = viewport.width - EDGE_MARGIN * 2 - EDGE_ARROW_CELL;
    return forms.find(entry => entry.widths.width <= room) || forms.at(-1);
}

// The rect `edgePlate` would dock for a growing cluster, from its running
// totals: a storm beyond one edge never re-sorts its members per agent.
function edgeClusterRect(ctx, cluster, side, viewport) {
    if (cluster.rect) return cluster.rect;
    const { oldest, members } = cluster;
    const size = members.length;
    const forms = size === 1 ? oldest.forms : groupForms(ctx, oldest, size, cluster.compact);
    const anchor = { side, anchorX: Math.round(cluster.sumX / size), anchorY: Math.round(cluster.sumY / size) };
    cluster.rect = dockEdge(anchor, edgeForm(forms, viewport), viewport).rect;
    return cluster.rect;
}

function growEdgeCluster(cluster, { members, oldest, sumX, sumY, compact }, byAge) {
    cluster.members.push(...members);
    if (byAge(oldest, cluster.oldest) < 0) cluster.oldest = oldest;
    cluster.sumX += sumX;
    cluster.sumY += sumY;
    cluster.compact &&= compact;
    cluster.rect = null;
}

function dockEdge(plate, form, viewport) {
    const widths = {
        ...form.widths,
        wordCell: form.widths.wordCell + EDGE_ARROW_CELL,
        width: form.widths.width + EDGE_ARROW_CELL,
    };
    // §4.3 — an edge chip is the chip behind the arrow cell (54 px single).
    const chip = form.compact ? { ...form.chip, width: form.chip.width + EDGE_ARROW_CELL } : null;
    const rect = edgeRect(plate.side, plate.anchorX, plate.anchorY, chip ? chip.width : widths.width, viewport);
    return { ...plate, ...form, widths, chip, rect };
}

// Different kinds on one side: step apart along the edge, never overlap. A
// horizontal run that passes the frame's right end slides back whole.
function stepApart(sidePlates, horizontal, viewport) {
    sidePlates.sort((a, b) => (horizontal ? a.rect.left - b.rect.left : a.rect.top - b.rect.top));
    for (let i = 1; i < sidePlates.length; i++) {
        const prev = sidePlates[i - 1].rect;
        const rect = sidePlates[i].rect;
        const shift = horizontal ? prev.right + 4 - rect.left : prev.bottom + 4 - rect.top;
        if (shift <= 0) continue;
        sidePlates[i].rect = clearReserved(horizontal
            ? { ...rect, left: rect.left + shift, right: rect.right + shift }
            : { ...rect, top: rect.top + shift, bottom: rect.bottom + shift }, viewport);
    }
    if (!horizontal) {
        let limit = viewport.height - EDGE_MARGIN;
        for (let i = sidePlates.length - 1; i >= 0; i--) {
            const plate = sidePlates[i];
            let top = Math.min(plate.rect.top, limit - PLATE_H);
            for (const chrome of [...(viewport.reserved || [])].sort((a, b) => b.top - a.top)) {
                if (rectsOverlap({ ...plate.rect, top, bottom: top + PLATE_H }, chrome, 2)) top = chrome.top - EDGE_MARGIN - PLATE_H;
            }
            plate.rect = clearReserved({ ...plate.rect, top, bottom: top + PLATE_H }, viewport);
            limit = plate.rect.top - 4;
        }
        return;
    }
    let limit = viewport.width - EDGE_MARGIN;
    for (let i = sidePlates.length - 1; i >= 0; i--) {
        const { rect } = sidePlates[i];
        const over = rect.right - limit;
        if (over > 0) sidePlates[i].rect = clearReserved({ ...rect, left: rect.left - over, right: rect.right - over }, viewport);
        limit = sidePlates[i].rect.left - 4;
    }
}

// Per side and kind, sweep along the edge: agents whose anchors lie within
// EDGE_CLUSTER_FRACTION of the edge length (or whose plates would land within
// EDGE_MERGE_PAD) are one off-view cluster and share one group plate with the
// exact member count — off-view agents have no beacons to tell apart, so a
// ladder of near-identical edge plates would only be noise. Kinds never mix;
// plates of different kinds on one side step apart along the edge.
function layoutEdgePlates(ctx, edgeItems, viewport, byAge, edgePairState = null, clock = 0) {
    const plates = [];
    for (const side of EDGE_SIDE_ORDER) {
        const horizontal = side === 'top' || side === 'bottom';
        const along = item => (horizontal ? item.x : item.y);
        const reach = (horizontal ? viewport.width : viewport.height) * EDGE_CLUSTER_FRACTION;
        const sidePlates = [];
        for (const kind of Object.values(KIND)) {
            const list = edgeItems
                .filter(item => item.side === side && item.kind === kind)
                .sort((a, b) => (along(a) - along(b)) || byAge(a, b));
            const clusters = [];
            for (const item of list) {
                const last = clusters[clusters.length - 1];
                let joinLast = false;
                if (last) {
                    const pKey = edgePairState ? `${side}:${pairKeyFor(last.members[0].id, item.id)}` : null;
                    const wasMerged = Boolean(pKey && edgePairState.get(pKey)?.value);
                    const effReach = wasMerged ? reach + HYSTERESIS_PX : reach;
                    const rawJoin = along(item) - last.start <= effReach;
                    joinLast = stabilizeBool(edgePairState, pKey, rawJoin, clock);
                }
                const single = {
                    start: along(item), members: [item], oldest: item,
                    sumX: item.x, sumY: item.y, compact: item.full === false, rect: null,
                };
                if (last && joinLast) growEdgeCluster(last, single, byAge);
                else clusters.push(single);
                while (clusters.length > 1) {
                    const prev = clusters[clusters.length - 2];
                    const tail = clusters[clusters.length - 1];
                    const pKey = edgePairState ? `${side}:pad:${pairKeyFor(prev.members[0].id, tail.members[0].id)}` : null;
                    const wasMerged = Boolean(pKey && edgePairState.get(pKey)?.value);
                    const effPad = wasMerged ? EDGE_MERGE_PAD + HYSTERESIS_PX : EDGE_MERGE_PAD;
                    const rawOverlap = rectsOverlap(
                        edgeClusterRect(ctx, prev, side, viewport), edgeClusterRect(ctx, tail, side, viewport), effPad);
                    if (!stabilizeBool(edgePairState, pKey, rawOverlap, clock)) break;
                    clusters.pop();
                    growEdgeCluster(prev, tail, byAge);
                }
            }
            for (const cluster of clusters) sidePlates.push(edgePlate(ctx, cluster.members, side, viewport, byAge));
        }
        stepApart(sidePlates, horizontal, viewport);
        // One edge too short for the full plates: chips, still exact.
        if (horizontal && sidePlates[0]?.rect.left < EDGE_MARGIN) {
            sidePlates.forEach((plate, i) => { sidePlates[i] = dockEdge(plate, plate.forms.at(-1), viewport); });
            stepApart(sidePlates, horizontal, viewport);
        }
        plates.push(...sidePlates);
    }
    return plates;
}

function fitName(ctx, name) {
    ctx.font = WORLD_BODY_FONT_11;
    return fitLabelText(ctx, name, NAME_MAX);
}

function naturalRect(x, tip, width) {
    const bottom = tip - NOTCH_ROWS;
    const left = Math.round(x - width / 2);
    return { left, top: bottom - PLATE_H, right: left + width, bottom };
}

// What a plate may draw, widest first: `text` and `widths` are its full
// fields, `chip` the crest chip's when `compact`.
function fullForm(ctx, word, text, age, tier) {
    // Reserve a full minutes-and-seconds field through the minute rollover.
    const field = age && tier != null ? age.padEnd(6, '0') : age;
    return { text, widths: plateWidths(ctx, word, field ? `${text} ${field}` : text, tier), compact: false, chip: null };
}

function chipForm(full, text, glyphs) {
    return { ...full, compact: true, chip: { text, width: crestChipWidth(glyphs) } };
}

function singlePlate(item) {
    return {
        word: item.kind.word,
        color: item.kind.color,
        motif: item.kind.motif,
        quiet: item.kind.quiet === true,
        age: item.age,
        anchorX: item.x,
        tip: item.tip,
        members: 1,
        hovered: item.hovered,
        since: item.since,
        tier: item.tier,
        ids: [item.id],
        key: attentionPlateKey([item.id]),
        forms: item.forms,
    };
}

function groupForms(ctx, oldest, size, compact) {
    const count = String(size);
    const forms = [fullForm(ctx, oldest.kind.word, `${count} · oldest ${fitName(ctx, oldest.name)}`, oldest.age, oldest.tier)];
    // §4.3 — a group chip shows the exact count; any member that calls for
    // the full plate (hovered, selected, ...) keeps the group's.
    if (compact) forms.push(chipForm(forms[0], count, count.length));
    return forms;
}

function groupPlate(ctx, members) {
    // Groups are single-kind (layout never unions across kinds).
    const kind = members[0].kind;
    const oldest = members[0];
    const forms = groupForms(ctx, oldest, members.length, members.every(item => item.full === false));
    let sumX = 0;
    let tip = Infinity;
    for (const item of members) {
        sumX += item.x;
        tip = Math.min(tip, item.tip);
    }
    return {
        word: kind.word,
        color: kind.color,
        motif: kind.motif,
        quiet: kind.quiet === true,
        age: oldest.age,
        anchorX: Math.round(sumX / members.length),
        tip,
        members: members.length,
        hovered: members.some(item => item.hovered),
        since: oldest.since,
        tier: oldest.tier,
        ids: members.map(item => item.id),
        key: attentionPlateKey(members.map(item => item.id)),
        forms,
    };
}

function placePlate(request, field, taken, slotState = null, clock = 0) {
    const { fixed, viewport, occupancyGrid } = field;
    const width = drawnWidth(request);
    const half = Math.round(width / 2) + 4;
    const candidates = [
        [0, 0], [0, -STACK_STEP], [-half, 0], [half, 0],
        [0, -STACK_STEP * 2], [-half, -STACK_STEP], [half, -STACK_STEP],
        [0, -STACK_STEP * 3], [-half * 2, 0], [half * 2, 0],
        [-half, -STACK_STEP * 2], [half, -STACK_STEP * 2], [0, -STACK_STEP * 4],
    ];
    // Exact below `limit`; at or above it the slot has already lost.
    const score = (idx, limit = Infinity) => {
        const [dx, dy] = candidates[idx];
        const rect = clampRect(naturalRect(request.anchorX + dx, request.tip + dy, width), viewport);
        let hits = fixed.hits(rect, limit);
        if (hits < limit) hits += taken.hits(rect, limit - hits);
        if (hits < limit && occupancyGrid && occupancyGrid.overlaps(rect.left, rect.top, rect.right, rect.bottom, 2)) hits += 2;
        return { idx, rect, hits };
    };
    let best = null;
    for (let idx = 0; idx < candidates.length; idx++) {
        const evaluated = score(idx, best?.hits);
        if (!best || evaluated.hits < best.hits) {
            best = evaluated;
            if (evaluated.hits === 0) break;
        }
    }
    if (slotState && request.ids?.length) {
        const { key } = request;
        const entry = slotState.get(key);
        if (!entry) {
            slotState.set(key, { idx: best.idx, pendingIdx: -1, pendingSince: 0, seenAt: clock });
        } else {
            entry.seenAt = clock;
            if (best.idx === entry.idx) {
                entry.pendingIdx = -1;
                entry.pendingSince = 0;
            } else {
                const prev = score(entry.idx);
                // Hold the committed slot while it remains collision-free (as
                // good as `best`) for DWELL_MS so a returning lower slot never
                // oscillates frame to frame.
                if (prev.hits <= best.hits) {
                    if (entry.pendingIdx !== best.idx) {
                        entry.pendingIdx = best.idx;
                        entry.pendingSince = clock;
                    } else if (clock - entry.pendingSince >= DWELL_MS) {
                        entry.idx = best.idx;
                        entry.pendingIdx = -1;
                        entry.pendingSince = 0;
                    }
                    if (entry.idx !== best.idx) best = prev;
                } else {
                    entry.idx = best.idx;
                    entry.pendingIdx = -1;
                    entry.pendingSince = 0;
                }
            }
        }
    }
    return { ...request, rect: best.rect, hits: best.hits };
}

function clampRect(rect, viewport) {
    const width = rect.right - rect.left;
    const height = rect.bottom - rect.top;
    const left = Math.max(EDGE_MARGIN, Math.min(viewport.width - EDGE_MARGIN - width, rect.left));
    const top = Math.max(EDGE_MARGIN, Math.min(viewport.height - EDGE_MARGIN - height - NOTCH_ROWS, rect.top));
    return clearReserved({ left, top, right: left + width, bottom: top + height }, viewport);
}

// Screen rects of every T1 plate and beacon, for plaque/name reservations.
// Off-frame tally tabs are excluded by default so a sliding tally never blanks
// a visible building plaque (tallies yield to plaques instead).
export function attentionScreenRects(layout, { includeTallies = false } = {}) {
    const out = [];
    // Layer 0 draws no plate: only the beacons claim screen.
    if (!layout?.theatre) for (const plate of layout?.plates || []) out.push(plate.rect);
    for (const beacon of layout?.beacons || []) out.push(beacon);
    if (includeTallies) {
        for (const tab of layout?.tallies || []) out.push(tab.rect);
    }
    return out;
}

/**
 * W5-C — Reserve a laid-out AttentionPlates result (or unplaced plate requests
 * via `reserveAttentionPlates`) at Layer 2 (`OVERLAY_LAYER_ATTENTION`) in the
 * shared 96 px `OverlayOccupancyGrid`.
 */
function reserveAttentionLayoutInGrid(grid, layout, { viewport = null, outRects = null, pad = 2 } = {}) {
    if (!grid || !layout) return 0;
    if (Array.isArray(layout)) {
        return reserveAttentionPlates(grid, layout, viewport, outRects, pad);
    }
    let count = 0;
    if (!layout.theatre) {
        const plates = layout.plates || [];
        for (let i = 0; i < plates.length; i++) {
            const r = plates[i]?.rect;
            if (!r) continue;
            grid.reserve(r.left, r.top, r.right, r.bottom, OVERLAY_LAYER_ATTENTION, i);
            count++;
        }
    }
    const beacons = layout.beacons || [];
    for (let i = 0; i < beacons.length; i++) {
        const b = beacons[i];
        if (!b) continue;
        grid.reserve(b.left, b.top, b.right, b.bottom, OVERLAY_LAYER_ATTENTION, 10000 + i);
        count++;
    }
    return count;
}

/**
 * Draws a layout from layoutAttentionPlates. `ctx` must be in CSS-pixel screen space.
 * `inkOnly` (the resident path, whose GPU drew `attentionMarkRecords` this
 * frame): clear every graphic's footprint instead of filling it, then print
 * the text — the overlay above the GPU marks carries only the ink. The W5.6
 * off-frame tally tabs are overlay-only walnut and draw whole either way.
 * `beaconsOnly` (XP-5 postcards): the beacons alone — no leader, plate or
 * tally tab, so no word and no name.
 * `theatreMode` (Layer 0, §4.2/§4.5; also a layout laid out with it): the
 * beacons alone, by Theatre's own label-layer state, never the postcard
 * guard. `glassPass` (§4.7): only the full twins of the plates The Glass
 * covers, for a caller that has clipped `ctx` to the lens.
 */
export function drawAttentionPlates(ctx, layout, {
    inkOnly = false,
    beaconsOnly: beaconsOnlyOption = false,
    theatreMode = false,
    glassPass = false,
} = {}) {
    if (!ctx || !(layout?.count || layout?.plates?.length || layout?.tallies?.length)) return;
    if (glassPass) {
        drawGlassTwins(ctx, layout);
        return;
    }
    const beaconsOnly = beaconsOnlyOption || theatreMode || layout.theatre === true;
    ctx.save();
    ctx.globalAlpha = 1;
    ctx.globalCompositeOperation = 'source-over';
    ctx.shadowColor = 'transparent';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'alphabetic';
    const fill = inkOnly
        ? (ink, left, top, width, height) => ctx.clearRect(left, top, width, height)
        : (ink, left, top, width, height) => {
            ctx.fillStyle = ink;
            ctx.fillRect(left, top, width, height);
        };
    if (!beaconsOnly) for (const plate of layout.plates) leaderFills(plate, fill);
    // A beacon stamp's opaque pixels erase exactly what they would cover.
    if (layout.beacons.length) {
        const transform = ctx.getTransform();
        const scale = Math.abs(transform.a) || 1;
        if (inkOnly) ctx.globalCompositeOperation = 'destination-out';
        ctx.save();
        ctx.setTransform(1, 0, 0, 1, 0, 0);
        ctx.imageSmoothingEnabled = false;
        for (const beacon of layout.beacons) {
            const stamp = beaconStamp(beacon, scale);
            if (!stamp) continue;
            const x = Math.round(beacon.left * transform.a + transform.e);
            const y = Math.round(beacon.top * transform.d + transform.f);
            const right = Math.round(beacon.right * transform.a + transform.e);
            const bottom = Math.round(beacon.bottom * transform.d + transform.f);
            ctx.drawImage(stamp.canvas, x, y, right - x, bottom - y);
        }
        ctx.restore();
        if (inkOnly) ctx.globalCompositeOperation = 'source-over';
    }
    if (beaconsOnly) {
        ctx.restore();
        return;
    }
    // A chip's motif is a graphic: the GPU records carry it on the resident
    // path, so the ink-only overlay leaves it to them.
    const stamp = inkOnly ? null : chipMotifPainter(ctx);
    for (const plate of layout.plates) {
        plateFills(plate, fill, stamp);
        drawPlateText(ctx, plate);
    }
    for (const tab of layout.tallies || []) drawTallyTab(ctx, tab);
    ctx.restore();
}

function chipMotifPainter(ctx) {
    return (motif, x, y) => drawOutlinedMotif(ctx, motif, x, y, { color: LABEL_INK.plate, outline: 'transparent' });
}

// §4.7 — The Glass pass: each covered plate's full twin, whole (overlay
// fills, above any GPU mark), under the caller's lens clip. Never on a
// postcard.
function drawGlassTwins(ctx, layout) {
    if (postcardFrame()) return;
    const twins = (layout.plates || []).filter(plate => plate.glass);
    if (!twins.length) return;
    ctx.save();
    ctx.globalAlpha = 1;
    ctx.globalCompositeOperation = 'source-over';
    ctx.shadowColor = 'transparent';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'alphabetic';
    const fill = (ink, left, top, width, height) => {
        ctx.fillStyle = ink;
        ctx.fillRect(left, top, width, height);
    };
    const stamp = chipMotifPainter(ctx);
    for (const plate of twins) {
        leaderFills(plate.glass, fill);
        plateFills(plate.glass, fill, stamp);
        drawPlateText(ctx, plate.glass);
    }
    ctx.restore();
}

// §7.1 roles a mark record carries: 2 = action-needed (the solid status-colour
// areas: status cell, notch status rows, the beacon's colour pixels), 0 = rim
// and plate ink (the beacon's dark outline and the edge arrow included), so
// 10.2's mark gain never lifts a dark ink.
const ROLE_RIM = 0;
const ROLE_MARK = 2;

// One texel per plate ink, sampled by the fill records (nearest, clamped to
// the texel, so every record is its ink's exact bytes). The C4 peak cream
// rides the same atlas for the verified-success peak frame (`inkMarkRecords`).
const MARK_INKS = Object.freeze([
    LABEL_INK.plateOutline,
    LABEL_INK.plate,
    ...Object.values(KIND).map(kind => kind.color),
    YOUR_MOVE.color,
    EFFECT_COLORS.peak,
]);
let markInkAtlas = null;

function markInks() {
    if (markInkAtlas) return markInkAtlas;
    if (typeof document === 'undefined') return null;
    const canvas = document.createElement('canvas');
    canvas.width = MARK_INKS.length;
    canvas.height = 1;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) return null;
    const texel = new Map();
    MARK_INKS.forEach((ink, index) => {
        ctx.fillStyle = ink;
        ctx.fillRect(index, 0, 1, 1);
        texel.set(ink, index);
    });
    markInkAtlas = { canvas, texel };
    return markInkAtlas;
}

const MARK_RECORD_POOL = [];

function markRecord(index, source, textureKey, pool = MARK_RECORD_POOL) {
    const record = pool[index] || (pool[index] = {
        prenormalized: true,
        blend: 'normal',
        alpha: 1,
        material: 0,
        elevation: 0,
        emissive: 0,
        emissiveGate: 1,
        occluder: 0,
        paletteRamp: false,
        writesDepth: false,
        depthKey: 0,
        footY: -1,
        frontCornerX: 0,
        frontCornerY: -1,
        ownerSlot: 0,
        landmarkId: 0,
        pageLayer: -1,
        textureRevision: 0,
    });
    record.source = source;
    record.textureKey = textureKey;
    record.sourceWidth = source.width;
    record.sourceHeight = source.height;
    record.sequence = index;
    return record;
}

/**
 * T1 on the resident path (§7.4): the layout's graphical pixels as V9 mark
 * records in draw order — leaders, beacons, then each plate's fills — with
 * rects in backing pixels (`scale` = the overlay's integer device scale) and
 * flag `screenSpace` (+ `actionMark` for role 2). Returns `out` (emptied
 * first), or null when the layout cannot be expressed exactly (no DOM, an
 * ink or motif without a texel), in which case the overlay draws the plates.
 * `beaconsOnly` (XP-5 postcards; also a Layer 0 layout): the beacons'
 * records alone. A crest chip's motif rides a plate-ink stamp record.
 */
export function attentionMarkRecords(layout, { scale = 1, out = [], beaconsOnly: beaconsOnlyOption = false } = {}) {
    out.length = 0;
    if (!layout?.plates.length && !layout?.beacons.length) return out;
    const beaconsOnly = beaconsOnlyOption || layout.theatre === true;
    const inks = markInks();
    if (!inks) return null;
    let complete = true;
    const stamp = (motif, x, y) => {
        const chipStamp = outlinedMotifStamp(motif, { step: 1, color: LABEL_INK.plate, outline: 'transparent', scale });
        if (!chipStamp) {
            complete = false;
            return;
        }
        const record = markRecord(out.length, chipStamp.canvas, `mark:chip:${chipStamp.key}`);
        record.sx = 0;
        record.sy = 0;
        record.sw = chipStamp.canvas.width;
        record.sh = chipStamp.canvas.height;
        // drawOutlinedMotif's device origin: one pixel up-left of the motif.
        record.x = Math.round((x - 1) * scale);
        record.y = Math.round((y - 1) * scale);
        record.width = chipStamp.canvas.width;
        record.height = chipStamp.canvas.height;
        record.role = ROLE_RIM;
        record.flags = GPU_RECORD_FLAGS.screenSpace;
        out.push(record);
    };
    const fill = (ink, left, top, width, height, role) => {
        const sx = inks.texel.get(ink);
        if (sx === undefined) {
            complete = false;
            return;
        }
        const record = markRecord(out.length, inks.canvas, 'mark:inks');
        record.sx = sx;
        record.sy = 0;
        record.sw = 1;
        record.sh = 1;
        record.x = left * scale;
        record.y = top * scale;
        record.width = width * scale;
        record.height = height * scale;
        record.role = role;
        record.flags = GPU_RECORD_FLAGS.screenSpace | (role === ROLE_MARK ? GPU_RECORD_FLAGS.actionMark : 0);
        out.push(record);
    };
    if (!beaconsOnly) for (const plate of layout.plates) leaderFills(plate, fill);
    for (const beacon of layout.beacons) {
        // Only the motif and the five-minute ring receive the status gain.
        for (const role of [ROLE_RIM, ROLE_MARK]) {
            const stamp = beaconStamp(beacon, scale, role);
            if (!stamp) return null;
            const record = markRecord(out.length, stamp.canvas, `mark:beacon:${stamp.key}`);
            record.sx = 0;
            record.sy = 0;
            record.sw = stamp.canvas.width;
            record.sh = stamp.canvas.height;
            record.x = Math.round(beacon.left * scale);
            record.y = Math.round(beacon.top * scale);
            record.width = stamp.canvas.width;
            record.height = stamp.canvas.height;
            record.role = role;
            record.flags = GPU_RECORD_FLAGS.screenSpace | (role === ROLE_MARK ? GPU_RECORD_FLAGS.actionMark : 0);
            out.push(record);
        }
    }
    if (!beaconsOnly) for (const plate of layout.plates) plateFills(plate, fill, stamp);
    return complete ? out : null;
}

/**
 * 10.2 — other overlay marks the GPU draws in one mark ink (the C4
 * verified-success cream peak frame, EffectStamps `takePeakMarks`): each
 * backing-px `{ left, top, width, height }` as a role-2 (`actionMark`) V9
 * screen-space record on the ink atlas. `pool` is the caller's own record
 * pool: this module's pool holds the frame's T1 records, which the same late
 * pass draws again above these. Returns `out` (emptied first), or null when
 * the ink has no texel (no DOM, or not a mark ink).
 */
export function inkMarkRecords(rects, ink, { out = [], pool = [] } = {}) {
    out.length = 0;
    const inks = markInks();
    const sx = inks?.texel.get(ink);
    if (sx === undefined) return null;
    for (const rect of rects) {
        const record = markRecord(out.length, inks.canvas, 'mark:inks', pool);
        record.sx = sx;
        record.sy = 0;
        record.sw = 1;
        record.sh = 1;
        record.x = rect.left;
        record.y = rect.top;
        record.width = rect.width;
        record.height = rect.height;
        record.role = ROLE_MARK;
        record.flags = GPU_RECORD_FLAGS.screenSpace | GPU_RECORD_FLAGS.actionMark;
        out.push(record);
    }
    return out;
}

function notchX(plate) {
    const { rect } = plate;
    return Math.max(rect.left + 4, Math.min(rect.right - 5, plate.anchorX));
}

// A displaced plate keeps a one-pixel elbow back to its beacon: vertical from
// the notch, then horizontal to the anchor column. Axis-aligned only.
// `fill(ink, left, top, width, height, role)` in CSS px, in draw order.
function leaderFills(plate, fill) {
    if (plate.side) return;
    const nx = notchX(plate);
    const fromY = plate.rect.bottom + NOTCH_ROWS;
    const toY = plate.tip;
    if (toY - fromY < 1 && nx === plate.anchorX) return;
    elbowLeaderFills(fill, nx, fromY, plate.anchorX, toY, plate.color);
}

// The one leader grammar for every displaced world label (T1 plates here, the
// W3.1 thought column in AgentSprite): a one-pixel core in `ink` inside a
// three-pixel dark outline, vertical at `x` from `fromY` to `toY`, then
// horizontal along `toY` to `anchorX`. Whole CSS px, axis-aligned only.
export function elbowLeaderFills(fill, x, fromY, anchorX, toY, ink) {
    const top = Math.min(fromY, toY);
    const height = Math.abs(toY - fromY) + 1;
    fill(LABEL_INK.plateOutline, x - 1, top, 3, height, ROLE_RIM);
    if (x !== anchorX) {
        fill(LABEL_INK.plateOutline, Math.min(x, anchorX) - 1, toY - 1, Math.abs(anchorX - x) + 3, 3, ROLE_RIM);
    }
    fill(ink, x, top, 1, height, ROLE_RIM);
    if (x !== anchorX) {
        fill(ink, Math.min(x, anchorX), toY, Math.abs(anchorX - x) + 1, 1, ROLE_RIM);
    }
}

// Only a plate that needs action takes the status gain.
function statusRole(plate) {
    return plate.quiet ? ROLE_RIM : ROLE_MARK;
}

// §4.3 — the crest chip: rim, one status-colour field, the motif in plate
// ink (an edge chip's behind its arrow cell), the age notches in the motif
// cell's right gutter (one pixel clear of the motif, ending at the cell's
// last column — never after the digits, where `1m▪` would read as a full
// stop), then the same notch to the beacon (or the edge arrow) as the plate.
function chipFills(plate, fill, stamp) {
    const { rect } = plate;
    const left = rect.left;
    const top = rect.top;
    const width = rect.right - rect.left;
    const offset = plate.wordOffset || 0;
    fill(LABEL_INK.plateOutline, left, top, width, PLATE_H, ROLE_RIM);
    fill(plate.color, left + 1, top + 1, width - 2, PLATE_H - 2, statusRole(plate));
    if (stamp && plate.motif) stamp(plate.motif, left + 1 + offset + 4, top + 4);
    const notchLeft = left + 1 + offset + CHIP_NOTCH_X;
    for (let row = 0; row < notchRows(plate.tier); row++) {
        fill(LABEL_INK.plate, notchLeft, top + 11 - row * 3, AGE_NOTCH_W, 2, ROLE_RIM);
    }
    plateTailFills(plate, fill);
}

function plateFills(plate, fill, stamp = null) {
    if (plate.compact) {
        chipFills(plate, fill, stamp);
        return;
    }
    const { rect, widths } = plate;
    const left = rect.left;
    const top = rect.top;
    const width = rect.right - rect.left;
    fill(LABEL_INK.plateOutline, left, top, width, PLATE_H, ROLE_RIM);
    fill(plate.color, left + 1, top + 1, widths.wordCell, PLATE_H - 2, statusRole(plate));
    fill(LABEL_INK.plate, left + 1 + widths.wordCell, top + 1, widths.textCell, PLATE_H - 2, ROLE_RIM);
    // W5.4 — age notches: one carved 3×2 row per wait-age rung above the
    // first, in plate ink at the status cell's right end, stacked up from
    // the word's last glyph row.
    const notchLeft = left + 1 + widths.wordCell - WORD_PAD - AGE_NOTCH_W;
    for (let row = 0; row < notchRows(plate.tier); row++) {
        fill(LABEL_INK.plate, notchLeft, top + 11 - row * 3, AGE_NOTCH_W, 2, ROLE_RIM);
    }
    plateTailFills(plate, fill);
}

// The edge arrow in front of the status cell, or the three-row notch under
// the plate pointing at the beacon.
function plateTailFills(plate, fill) {
    const { rect } = plate;
    const top = rect.top;
    if (plate.side) {
        arrowFills(plate.side, rect.left + 1 + WORD_PAD, rect.top + 5, LABEL_INK.plate, fill);
    } else {
        // Notch: three stepped rows under the plate in the status colour,
        // with a dark outline, pointing down at the beacon.
        const nx = notchX(plate);
        const bottom = top + PLATE_H;
        fill(LABEL_INK.plateOutline, nx - 3, bottom, 7, 1, ROLE_RIM);
        fill(LABEL_INK.plateOutline, nx - 2, bottom + 1, 5, 1, ROLE_RIM);
        fill(LABEL_INK.plateOutline, nx - 1, bottom + 2, 3, 1, ROLE_RIM);
        const role = statusRole(plate);
        fill(plate.color, nx - 2, bottom - 1, 5, 1, role);
        fill(plate.color, nx - 1, bottom, 3, 1, role);
        fill(plate.color, nx, bottom + 1, 1, 1, role);
    }
}

function drawPlateText(ctx, plate) {
    const { rect, widths } = plate;
    const left = rect.left;
    const top = rect.top;
    if (plate.compact) {
        // §4.3 — the chip's one word: a single's age, a group's exact count.
        if (!plate.chip?.text) return;
        ctx.font = WORLD_BODY_FONT_11;
        ctx.fillStyle = LABEL_INK.plate;
        ctx.fillText(plate.chip.text, left + 1 + (plate.wordOffset || 0) + CHIP_MOTIF_CELL, top + 12);
        return;
    }
    ctx.font = WORLD_DISPLAY_FONT_8;
    ctx.fillStyle = LABEL_INK.plate;
    ctx.fillText(plate.word, left + 1 + WORD_PAD + (plate.wordOffset || 0), top + 13);
    ctx.font = WORLD_BODY_FONT_11;
    const textX = left + 1 + widths.wordCell + TEXT_PAD;
    ctx.fillStyle = LABEL_INK.text;
    ctx.fillText(plate.text, textX, top + 12);
    if (plate.age) {
        ctx.fillStyle = LABEL_INK.textDim;
        ctx.fillText(plate.age, textX + measureLabelText(ctx, `${plate.text} `), top + 12);
    }
}

// Cache the mounted variants with their underlying WorldLabelKit stamp so
// they expire with it. Canvas uses both inks in one blit. The resident pass
// gets the same geometry split into dark and status-colour stamps.
const PLAIN_BEACONS = new WeakMap();
const RINGED_BEACONS = new WeakMap();

function beaconStamp(beacon, scale, role = null) {
    const { kind, step, ring } = beacon;
    const dark = LABEL_INK.plateOutline;
    const motif = outlinedMotifStamp(kind.motif, {
        step, scale,
        color: role === ROLE_RIM ? dark : kind.color,
        outline: role === ROLE_MARK ? 'transparent' : dark,
    });
    if (!motif) return null;
    const cache = ring ? RINGED_BEACONS : PLAIN_BEACONS;
    const cached = cache.get(motif);
    if (cached) return cached;

    const size = beacon.right - beacon.left;
    const height = size === BEACON_SIZE ? size - BEACON_FOOT : size;
    const { unit } = motif;
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = size * unit;
    const ctx = canvas.getContext('2d');
    const fill = (x, y, w, h) => ctx.fillRect(x * unit, y * unit, w * unit, h * unit);
    if (role !== ROLE_MARK) {
        ctx.fillStyle = dark;
        fill(0, 3, size, height - 6);
        for (let row = 0; row < 3; row++) {
            const cut = 3 - row;
            fill(cut, row, size - 2 * cut, 1);
            fill(cut, height - 1 - row, size - 2 * cut, 1);
        }
        if (height < size) {
            fill(size / 2 - 3, height, 6, 1);
            fill(size / 2 - 1, height + 1, 2, 1);
        }
    }
    if (ring && role !== ROLE_RIM) {
        ctx.fillStyle = kind.color;
        for (const edge of [1, size - 2]) {
            fill(3, edge, size - 6, 1);
            fill(edge, 3, 1, size - 6);
        }
        for (const x of [2, size - 3]) {
            fill(x, 2, 1, 1);
            fill(x, size - 3, 1, 1);
        }
    }
    ctx.drawImage(motif.canvas, (size - motif.size) / 2 * unit, (height - motif.size) / 2 * unit);
    const stamp = { canvas, key: `${motif.key}|${ring ? 'ring' : 'mount'}` };
    cache.set(motif, stamp);
    return stamp;
}

// W5.6 — one off-frame tally tab: the T5 walnut board at plate height, the
// stepped edge arrow in walnut gold, a carved divider, then the counts in
// the plaque count ink. Overlay only; static.
function drawTallyTab(ctx, tab) {
    const { rect } = tab;
    paintWalnutBoard(ctx, rect.left, rect.top, rect.right - rect.left, PLATE_H);
    const fill = (ink, left, top, width, height) => {
        ctx.fillStyle = ink;
        ctx.fillRect(left, top, width, height);
    };
    arrowFills(tab.side, rect.left + 1 + TALLY_PAD, rect.top + 5, WALNUT.text, fill);
    const dividerX = rect.left + 1 + TALLY_PAD + 7 + TALLY_PAD;
    fill(WALNUT.divider, dividerX, rect.top + 2, 1, PLATE_H - 4);
    ctx.font = WORLD_BODY_FONT_11;
    ctx.fillStyle = WALNUT.count;
    ctx.fillText(tab.text, dividerX + 1 + TALLY_PAD, rect.top + 12);
}

// Edge arrow: a 7×7 pixel arrow with its top-left at (x0, y0), pointing past
// the frame on `side` (the authored down arrow, flipped or transposed for the
// other sides) — the edge plate's in plate ink, the tally tab's in walnut gold.
function arrowFills(side, x0, y0, ink, fill) {
    const size = EDGE_ARROW_DOWN.length;
    for (let row = 0; row < size; row++) {
        for (let col = 0; col < size; col++) {
            const filled = side === 'bottom' ? EDGE_ARROW_DOWN[row][col]
                : side === 'top' ? EDGE_ARROW_DOWN[size - 1 - row][col]
                    : side === 'right' ? EDGE_ARROW_DOWN[col][row]
                        : EDGE_ARROW_DOWN[size - 1 - col][row];
            if (filled === '#') fill(ink, x0 + col, y0 + row, 1, 1, ROLE_RIM);
        }
    }
}
