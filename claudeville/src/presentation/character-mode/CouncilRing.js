import { hexToRgbTuple } from '../../domain/utils/ColorMath.js';
import { AgentStatus } from '../../domain/value-objects/AgentStatus.js';
import { THEME, WORLD_DISPLAY_FONT_8 } from '../../config/theme.js';
import { measureLabelText, snapScreenOrigin } from './WorldLabelKit.js';
import { getTeamColor } from '../shared/TeamColor.js';
import { eventBus } from '../../domain/events/DomainEvent.js';
import { BUILDING_DEFS } from '../../config/buildings.js';
import { tileToWorld, worldToTile } from './Projection.js';
import { getActiveMarkGovernor, markPolicyFor, MarkTier } from './MarkGovernor.js';
import { pulseBand01 } from './PulsePolicy.js';
import { gradeColor } from './AtmosphereState.js';
import { dottedCurve, snap } from './EffectStamps.js';
import { drawSquadPennon, SQUAD_DEVICES } from './PixelPennant.js';
import { cueNoteDue } from '../shared/audio/CueScore.js';
import { postcardFrame } from './Postcard.js';

// Ground marks are graded with the island. Give them and the related
// overlay cues a light cast from the same weather-adjusted horizon, keeping
// the 5% day and 22% night strengths without applying the full grade twice.
// The director consumes worldTint and forwards the grade to the sealed letter.
const markTints = new WeakMap();

export function markTint(lightGrade) {
    if (!lightGrade?.skyHorizon) return null;
    let tint = markTints.get(lightGrade);
    if (!tint) {
        const rgb = hexToRgbTuple(lightGrade.skyHorizon);
        const alpha = 0.05 + 0.17 * lightGrade.night;
        tint = { worldTint: `rgba(${rgb.join(', ')}, ${alpha.toFixed(3)})`, lightGrade };
        markTints.set(lightGrade, tint);
    }
    return tint;
}

export function markColor(hex, lightGrade) {
    return gradeColor(hex, markTint(lightGrade));
}

const MAX_TALK_ARCS = 8;
// #27 — slow band: one full mote traversal per ~1.8s travelling along the arc.
const TALK_MOTE_PERIOD_MS = 1800;
const COMMAND_PLAZA = { tileX: 16, tileY: 19 };
const TEAM_GATHER_COOLDOWN_MS = 5 * 60 * 1000;
const TEAM_GATHER_RADIUS_TILES = 12;
// 5.3 — one gather ceremony is legible at a time: its notches land on the
// council cue's successive bells, the team mark on the final one, and the whole
// roll call clears again so the default frame keeps only the quiet outline.
const COUNCIL_CEREMONY_HOLD_MS = 8000;
const COUNCIL_NOTCH_SIZE = 4;
// Clear of the gathered bodies: the mark sits above the huddle, not inside it.
const COUNCIL_MARK_LIFT = 96;
let _councilCeremony = null;
const _teamGatherCooldownsByOwner = new WeakMap();
const _commandPlazaVisitTiles = (BUILDING_DEFS.find(def => def.type === 'command')?.visitTiles || []).map(tile => ({ ...tile }));
// W7.4 (D2: squad = shape) — a squad is a live parent with at least two live
// children. Each live squad holds one of four shapes (pennon device + tether
// pattern) for as long as it lives: a new squad probes from its id hash to
// the first shape no other live squad holds, like RepoColor's visible-slot
// probe, and never shifts a squad that already has one. Hue stays the repo's.
export const SQUAD_MIN_CHILDREN = 2;
export const SQUAD_TETHER_PATTERNS = Object.freeze([
    Object.freeze([1, 0, 0]), // dot
    Object.freeze([1, 1, 1, 0, 0, 0]), // bar
    Object.freeze([1, 0, 1, 0, 0, 0, 0]), // pair
    Object.freeze([1, 1, 1, 0, 1, 0, 0, 0]), // chevron
]);
// The standard stands on the ground beside the leader: its pole foot sits on
// the leader's foot row, this many texels clear of the body's half-width, on
// whichever side no neighbour's body would hide it (right first).
const SQUAD_PENNON_GAP = 2;
// The ground notch sits in front of the leader, below its rings.
const SQUAD_NOTCH_DROP = 8;
// Squad cords lie on the ground plane feet to feet, never across a body:
// quieter than the rings, broken around every member's footprint. A cord
// (and a talk arc) between two bodies already within about a tile of each
// other draws nothing: their closeness says it. Source alpha is 0.88: at
// neutral lighting, uncrowded secondary admission (0.78) snaps to about 0.69;
// half-strength admission snaps to about 0.44 (the repo course is 0.78).
// Each lit texel keeps a keyline under it so it reads on cobble and grass.
const SQUAD_TETHER_ALPHA = 0.88;
const NEAR_PAIR_TILES = 1.25;
const SQUAD_FOOTPRINT = { rx: 12, ry: 5 };
const MAX_SQUAD_CORDS = 80;
const _squadShapes = new Map();

function squadHash(text) {
    let hash = 2166136261;
    const value = String(text || '');
    for (let i = 0; i < value.length; i++) {
        hash ^= value.charCodeAt(i);
        hash = Math.imul(hash, 16777619);
    }
    return hash >>> 0;
}

function liveSquadSprite(sprite) {
    return Boolean(sprite) && !sprite.isArrivalPending?.() && !(sprite.agent?.isDeparted && !sprite.leaving);
}

/**
 * Live squads from `parentToChildren` (Map parent id → Set|Array of child
 * ids) and the drawn sprites (Map id → sprite). Returns `[{ parentId,
 * childIds, shape }]` ordered by parent id; `shape` indexes
 * SQUAD_TETHER_PATTERNS and SQUAD_DEVICES. `registry` is the sticky shape
 * map (module state by default; tests pass their own).
 */
export function resolveSquads(parentToChildren, agentSprites, { registry = _squadShapes } = {}) {
    const squads = [];
    if (!parentToChildren?.entries || !agentSprites?.get) return squads;
    for (const [parentId, childIds] of parentToChildren.entries()) {
        if (!liveSquadSprite(agentSprites.get(parentId))) continue;
        const live = [];
        for (const childId of childIds || []) {
            if (childId !== parentId && liveSquadSprite(agentSprites.get(childId))) live.push(childId);
        }
        if (live.length >= SQUAD_MIN_CHILDREN) squads.push({ parentId, childIds: live, shape: -1 });
    }
    squads.sort((a, b) => (a.parentId < b.parentId ? -1 : a.parentId > b.parentId ? 1 : 0));
    const liveIds = new Set(squads.map(squad => squad.parentId));
    for (const id of registry.keys()) if (!liveIds.has(id)) registry.delete(id);
    const taken = new Set();
    for (const squad of squads) {
        if (!registry.has(squad.parentId)) continue;
        squad.shape = registry.get(squad.parentId);
        taken.add(squad.shape);
    }
    const count = SQUAD_TETHER_PATTERNS.length;
    for (const squad of squads) {
        if (squad.shape >= 0) continue;
        const start = squadHash(squad.parentId) % count;
        let shape = start;
        for (let step = 0; step < count; step++) {
            const candidate = (start + step) % count;
            if (!taken.has(candidate)) { shape = candidate; break; }
        }
        squad.shape = shape;
        taken.add(shape);
        registry.set(squad.parentId, shape);
    }
    return squads;
}

// The camera transform includes the backing-store scale. Leave unknown or
// rotated contexts uncropped. Allow for snapping and the lower keyline.
function tetherView(ctx) {
    const t = ctx.getTransform?.();
    if (!t || t.b || t.c || !(t.a > 0 && t.d > 0) || !ctx.canvas?.width || !ctx.canvas.height) return null;
    const { e = 0, f = 0 } = t;
    return {
        left: -e / t.a - 2, right: (ctx.canvas.width - e) / t.a + 2,
        top: -f / t.d - 2, bottom: (ctx.canvas.height - f) / t.d + 2,
    };
}

function crossesView(a, b, view) {
    if (!view) return true;
    if (Math.max(a.x, b.x) < view.left || Math.min(a.x, b.x) > view.right
        || Math.max(a.y, b.y) < view.top || Math.min(a.y, b.y) > view.bottom) return false;
    // The segment's normal is the remaining separating axis. Keep crossings
    // even if neither endpoint is on screen.
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    return Math.abs(dx * (view.top + view.bottom - 2 * a.y) - dy * (view.left + view.right - 2 * a.x))
        <= Math.abs(dx) * (view.bottom - view.top) + Math.abs(dy) * (view.right - view.left);
}

// Every snapped ellipse covers eleven rows, each at most 25 texels wide.
// OR each span into at most two 32-bit cells. Overlapping feet cost no
// extra lookups, even if the entire squad gathers on one tile.
const FOOT_SPANS = Array.from({ length: 2 * SQUAD_FOOTPRINT.ry + 1 }, (_, row) => {
    const dy = (row - SQUAD_FOOTPRINT.ry) / SQUAD_FOOTPRINT.ry;
    return Math.floor(SQUAD_FOOTPRINT.rx * Math.sqrt(1 - dy * dy));
});

function footprintGrid(feet) {
    let left = Infinity;
    let top = Infinity;
    for (const foot of feet) {
        left = Math.min(left, foot.x - SQUAD_FOOTPRINT.rx);
        top = Math.min(top, foot.y - SQUAD_FOOTPRINT.ry);
    }
    // Sparse rows relative to the squad's bounds work at negative world x too.
    const rows = [];
    for (const foot of feet) {
        const x = foot.x - left;
        const y = foot.y - top - SQUAD_FOOTPRINT.ry;
        for (let i = 0; i < FOOT_SPANS.length; i++) {
            const row = rows[y + i] ??= [];
            const lo = x - FOOT_SPANS[i];
            const hi = x + FOOT_SPANS[i];
            const from = -1 << (lo & 31);
            const to = -1 >>> (31 - (hi & 31));
            if ((lo >> 5) === (hi >> 5)) {
                row[lo >> 5] |= from & to;
            } else {
                row[lo >> 5] |= from;
                row[hi >> 5] |= to;
            }
        }
    }
    return { rows, left, top };
}

function insideFootprint(x, y, grid) {
    const column = x - grid.left;
    return grid.rows[y - grid.top]?.[column >> 5] & (1 << (column & 31));
}

// A straight ground-plane run walked one texel at a time with a fixed on/off
// pattern: the squad's tether shape. Static (no march), whole texels only.
// Texels inside any `clear` footprint stay dark but still advance the
// pattern, so the cord reads as passing under the body's feet. Two passes —
// the keyline texel under every lit texel first, then the lit texels — so no
// keyline lands on a lit texel whichever way the run walks.
function patternLine(ctx, start, end, pattern, color, keyline, clear, view, lit) {
    const dx = end.x - start.x;
    const dy = end.y - start.y;
    const steps = Math.max(1, Math.ceil(Math.hypot(dx, dy)));
    let lastX = NaN;
    let lastY = NaN;
    let index = 0;
    let count = 0;
    ctx.fillStyle = keyline;
    for (let i = 0; i <= steps; i++) {
        const t = i / steps;
        const px = Math.round(start.x + dx * t);
        const py = Math.round(start.y + dy * t);
        if (px === lastX && py === lastY) continue;
        lastX = px;
        lastY = py;
        if (!pattern[index++ % pattern.length]) continue;
        if (view && (px < view.left || px > view.right || py < view.top || py > view.bottom)) continue;
        if (insideFootprint(px, py, clear)) continue;
        if (!insideFootprint(px, py + 1, clear)) ctx.fillRect(px, py + 1, 1, 1);
        lit[count++] = px;
        lit[count++] = py;
    }
    ctx.fillStyle = color;
    for (let i = 0; i < count; i += 2) ctx.fillRect(lit[i], lit[i + 1], 1, 1);
}

function squadFoot(sprite) {
    return { x: snap(sprite.x), y: snap(sprite.y) + 1 };
}

function tileGap(a, b) {
    const ta = worldToTile(a.x, a.y);
    const tb = worldToTile(b.x, b.y);
    return Math.hypot(ta.tileX - tb.tileX, ta.tileY - tb.tileY);
}

function bodyHalfWidth(sprite) {
    const width = Number(sprite?._stableContentWidth?.()) || 28;
    return Math.ceil(width / 2);
}

// Which side of the leader the standard stands on: right unless a
// neighbour's body (standing level with or in front of the pole, where the
// ground layer would lose it) covers that side and the left is clear.
export function squadPennonSide(leader, agentSprites) {
    const reach = bodyHalfWidth(leader) + SQUAD_PENNON_GAP;
    const covered = (side) => {
        const poleX = leader.x + side * (reach + 4);
        for (const other of agentSprites?.values?.() || []) {
            if (other === leader || !liveSquadSprite(other)) continue;
            const dy = other.y - leader.y;
            if (dy < -6 || dy > 40) continue;
            if (Math.abs(other.x - poleX) < bodyHalfWidth(other) + 4) return true;
        }
        return false;
    };
    return covered(1) && !covered(-1) ? -1 : 1;
}

function scaleHex(hex, k) {
    const text = String(hex || '');
    if (!/^#[0-9a-f]{6}$/i.test(text)) return text;
    const n = parseInt(text.slice(1), 16);
    const c = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map(v => Math.max(0, Math.min(255, Math.round(v * k))));
    return `#${c.map(v => v.toString(16).padStart(2, '0')).join('')}`;
}

// FK-3 — which members get a cord. Every member of a small squad does; a
// larger squad draws one cord per building cluster (to the member nearest the
// leader), and every cord while the leader is selected or hovered. Members
// within about a tile of the leader never need one: their closeness says it.
const SQUAD_ALL_CORDS_MAX = 4;
const SQUAD_CLUSTER_TILES = 4;

// A member clusters by its building only on recorded arrival: its behavior
// state logged an arrival (`AgentBehaviorState.arrive`, called when the body
// reaches its route's end) for that same building, and it stands still. A
// walker, or a member whose route failed short of the door (no arrival is
// recorded for a failed route), clusters by the tile it stands on, never by
// where it was headed.
function squadClusterKey(sprite) {
    const behavior = sprite?.behavior;
    const arrived = !sprite?.moving && sprite?._lastBuildingType
        && behavior?.arrivedAt != null && behavior.building === sprite._lastBuildingType;
    if (arrived) return `b:${sprite._lastBuildingType}`;
    const tile = worldToTile(sprite.x, sprite.y);
    return `t:${Math.floor(tile.tileX / SQUAD_CLUSTER_TILES)},${Math.floor(tile.tileY / SQUAD_CLUSTER_TILES)}`;
}

export function squadCordChildIds(leader, childIds, agentSprites) {
    const far = [];
    for (const id of childIds || []) {
        const child = agentSprites?.get?.(id);
        if (!child) continue;
        const gap = tileGap(leader, child);
        if (gap >= NEAR_PAIR_TILES) far.push({ id, child, gap });
    }
    const ids = childIds?.length ?? childIds?.size ?? 0;
    if (ids <= SQUAD_ALL_CORDS_MAX || leader?.selected || leader?.hovered) return new Set(far.map(entry => entry.id));
    const nearestByCluster = new Map();
    for (const entry of far) {
        const key = squadClusterKey(entry.child);
        const best = nearestByCluster.get(key);
        if (!best || entry.gap < best.gap || (entry.gap === best.gap && entry.id < best.id)) nearestByCluster.set(key, entry);
    }
    return new Set([...nearestByCluster.values()].map(entry => entry.id));
}

function cordPriority(child) {
    if (child.selected || child.hovered) return 3;
    const status = child.agent?.status;
    if (status === AgentStatus.WAITING_ON_USER || status === AgentStatus.ERRORED || status === AgentStatus.RATE_LIMITED) return 2;
    return status === AgentStatus.WORKING ? 1 : 0;
}

// Keep important cords first. One long background cord per angular sector
// describes the remaining fan without repeatedly painting the same path.
function limitCords(start, cords) {
    if (cords.length <= MAX_SQUAD_CORDS) return cords;
    const important = [];
    const sectors = new Map();
    for (const cord of cords) {
        if (cord.priority) {
            important.push(cord);
            continue;
        }
        const dx = cord.x - start.x;
        const dy = cord.y - start.y;
        const sector = Math.floor((Math.atan2(dy, dx) + Math.PI) * MAX_SQUAD_CORDS / (2 * Math.PI)) % MAX_SQUAD_CORDS;
        cord.distance = dx * dx + dy * dy;
        if (!sectors.has(sector) || sectors.get(sector).distance < cord.distance) sectors.set(sector, cord);
    }
    important.sort((a, b) => b.priority - a.priority);
    return important.concat([...sectors.values()]).slice(0, MAX_SQUAD_CORDS);
}

function squadAccent(parent) {
    return parent?.thoughtRepoAccent?.() || parent?._providerTrimColor?.() || parent?.providerTrimColor || '#8b8b9e';
}

// The static ground notch: a 5-texel wedge pointing at the feet, in front of
// the rings. A one-texel outline in a darker step of the same accent keeps it
// legible on ground of its own hue (a green repo on grass), and the keyline
// sits one texel under the outline.
const NOTCH_OUTLINE_STEP = 0.45;
function notchWedge(ctx, left, top) {
    ctx.fillRect(left - 3, top - 1, 7, 2);
    ctx.fillRect(left - 2, top + 1, 5, 1);
    ctx.fillRect(left - 1, top + 2, 3, 1);
    ctx.fillRect(left, top + 3, 1, 1);
}

function drawSquadNotch(ctx, x, y, color, keyline, outline = keyline) {
    const left = snap(x);
    const top = snap(y) + SQUAD_NOTCH_DROP;
    ctx.fillStyle = keyline;
    notchWedge(ctx, left, top + 1);
    ctx.fillStyle = outline;
    notchWedge(ctx, left, top);
    ctx.fillStyle = color;
    ctx.fillRect(left - 2, top, 5, 1);
    ctx.fillRect(left - 1, top + 1, 3, 1);
    ctx.fillRect(left, top + 2, 1, 1);
}

function tileToScreen(tile) {
    return tileToWorld(tile);
}

function relationshipSnapshot(relationship) {
    if (!relationship) return null;
    return typeof relationship.getSnapshot === 'function' ? relationship.getSnapshot() : relationship;
}

function teamGatherCooldowns(relationship, create = true) {
    if (!relationship || (typeof relationship !== 'object' && typeof relationship !== 'function')) return null;
    let cooldowns = _teamGatherCooldownsByOwner.get(relationship);
    if (!cooldowns && create) {
        cooldowns = new Map();
        _teamGatherCooldownsByOwner.set(relationship, cooldowns);
    }
    return cooldowns;
}

export function releaseCouncilRingState(relationship) {
    if (!relationship || (typeof relationship !== 'object' && typeof relationship !== 'function')) return;
    _teamGatherCooldownsByOwner.delete(relationship);
    _councilCeremony = null;
}

export function getCouncilRingDiagnostics(relationship) {
    return {
        teamGatherCooldowns: teamGatherCooldowns(relationship, false)?.size || 0,
        cooldownMs: TEAM_GATHER_COOLDOWN_MS,
        ceremonyTeam: _councilCeremony?.teamName || null,
        ceremonyMembers: _councilCeremony?.members.length || 0,
    };
}

function rgba(hex, alpha) {
    const text = String(hex || '');
    if (!/^#[0-9a-f]{6}$/i.test(text)) return text;
    const r = parseInt(text.slice(1, 3), 16);
    const g = parseInt(text.slice(3, 5), 16);
    const b = parseInt(text.slice(5, 7), 16);
    return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

function lightBoost(lighting) {
    return Math.max(0.45, Math.min(1.8, lighting?.lightBoost ?? 1));
}

// Tethers and the council outline are texel-dot curves (EffectStamps
// `dottedCurve`), never AA strokes: every dot is a whole art texel and alpha
// moves in 1/16 steps so the pulse bands never smear partial pixels.
function steppedAlpha(alpha) {
    return Math.max(0, Math.min(1, Math.round(alpha * 16) / 16));
}

function sortedSpritesForTeam(memberIds, agentSprites) {
    const sprites = [];
    for (const id of memberIds || []) {
        const sprite = agentSprites?.get?.(id);
        if (sprite && !sprite.isArrivalPending?.()) sprites.push(sprite);
    }
    if (sprites.length < 2) return sprites;
    const cx = sprites.reduce((sum, sprite) => sum + sprite.x, 0) / sprites.length;
    const cy = sprites.reduce((sum, sprite) => sum + sprite.y, 0) / sprites.length;
    return sprites.sort((a, b) => Math.atan2(a.y - cy, a.x - cx) - Math.atan2(b.y - cy, b.x - cx));
}

function isIdleSprite(sprite) {
    return sprite?.agent?.status === AgentStatus.IDLE;
}

export function applyTeamPlazaPreferences(relationship, agentSprites) {
    const snapshot = relationshipSnapshot(relationship);
    if (!snapshot?.teamToMembers || !agentSprites) return;

    const preferredIds = new Set();
    for (const memberIds of snapshot.teamToMembers.values()) {
        const idle = memberIds
            .map(id => agentSprites.get(id))
            .filter(isIdleSprite);
        if (idle.length < 2) continue;
        for (const sprite of idle) preferredIds.add(sprite.agent.id);
    }

    for (const sprite of agentSprites.values()) {
        sprite.setTeamPlazaPreference?.(preferredIds.has(sprite.agent?.id));
    }

    if (snapshot.parentToChildren) {
        for (const [parentId, childIds] of snapshot.parentToChildren.entries()) {
            if (!childIds || childIds.size < 2) continue;
            const parent = agentSprites.get(parentId);
            if (!parent || !isIdleSprite(parent)) continue;
            const parentTile = worldToTile(parent.x, parent.y);
            for (const childId of childIds) {
                const child = agentSprites.get(childId);
                if (!child || !isIdleSprite(child)) continue;
                if (typeof child.setFamilyPlazaPreference === 'function') {
                    child.setFamilyPlazaPreference(parentTile.tileX, parentTile.tileY);
                }
            }
        }
    }

    applyTeamGatherChoreography(relationship, agentSprites);
}

export function applyTeamGatherChoreography(snapshot, agentSprites, { now = performance.now() } = {}) {
    const data = relationshipSnapshot(snapshot);
    if (!data?.teamToMembers || !agentSprites) return;
    const cooldowns = teamGatherCooldowns(snapshot);
    const liveTeams = new Set(data.teamToMembers.keys());
    for (const teamName of cooldowns?.keys?.() || []) {
        if (!liveTeams.has(teamName)) cooldowns.delete(teamName);
    }

    for (const [teamName, memberIds] of data.teamToMembers.entries()) {
        // A team that has never gathered has no cooldown to serve. `now` is
        // `performance.now()`, so treating a missing entry as 0 held every
        // first gather back for the page's first five minutes.
        const last = cooldowns?.get(teamName);
        if (last != null && now - last < TEAM_GATHER_COOLDOWN_MS) continue;

        const idle = [];
        let blocked = false;
        for (const id of memberIds) {
            const sprite = agentSprites.get(id);
            if (!sprite) continue;
            if (sprite.agent?.status === AgentStatus.WAITING_ON_USER) { blocked = true; break; }
            if (!isIdleSprite(sprite)) continue;
            if (sprite.isArrivalPending?.()) continue;
            idle.push(sprite);
        }
        if (blocked || idle.length < 2) continue;

        let maxDist = 0;
        for (let i = 0; i < idle.length && maxDist <= TEAM_GATHER_RADIUS_TILES; i++) {
            const a = worldToTile(idle[i].x, idle[i].y);
            for (let j = i + 1; j < idle.length; j++) {
                const b = worldToTile(idle[j].x, idle[j].y);
                const d = Math.hypot(a.tileX - b.tileX, a.tileY - b.tileY);
                if (d > maxDist) maxDist = d;
                if (maxDist > TEAM_GATHER_RADIUS_TILES) break;
            }
        }
        if (maxDist > TEAM_GATHER_RADIUS_TILES) continue;

        const cx = idle.reduce((sum, s) => sum + s.x, 0) / idle.length;
        const cy = idle.reduce((sum, s) => sum + s.y, 0) / idle.length;
        const centroidTile = worldToTile(cx, cy);
        const sorted = idle
            .map(sprite => ({ sprite, angle: Math.atan2(sprite.y - cy, sprite.x - cx) }))
            .sort((a, b) => a.angle - b.angle);

        const slotCount = _commandPlazaVisitTiles.length || 1;
        const centroidArc = sorted.map((entry, index) => {
            const slotIndex = index % slotCount;
            const tile = _commandPlazaVisitTiles[slotIndex] || COMMAND_PLAZA;
            return {
                agentId: entry.sprite.agent.id,
                angle: entry.angle,
                slotIndex,
                tileX: tile.tileX,
                tileY: tile.tileY,
            };
        });

        const members = sorted.map(entry => entry.sprite.agent.id);
        cooldowns?.set(teamName, now);
        // 5.3 — the roll call this gather is about to draw. One ceremony at a
        // time: a busier village gets the same quiet outline it has today.
        _councilCeremony = { teamName, members, startedAt: now };
        eventBus.emit('team:gather', {
            teamName,
            members: [...members],
            plazaTile: { tileX: centroidTile.tileX, tileY: centroidTile.tileY },
            centroidArc,
        });
    }
}

// 5.3 — the gather roll call. One static notch per gathered member, each on the
// council cue's successive bell (members past the fifth land on the final one),
// then a static `team · N` mark stating the whole membership. Reduced motion
// and a silent village draw every mark at once: the roll call never waits on
// sound, and the count is never carried by the music alone.
//
// Drawn in the upper overlay, not the ground pass: a notch under a body is a
// notch nobody can read.
function drawGatherRollCall(ctx, {
    agentSprites,
    zoom = 1,
    now = performance.now(),
    motionScale = 1,
    lightGrade = null,
}) {
    const ceremony = _councilCeremony;
    if (!ceremony) return;
    if (now - ceremony.startedAt > COUNCIL_CEREMONY_HOLD_MS) {
        _councilCeremony = null;
        return;
    }

    const teamName = ceremony.teamName;
    const sprites = ceremony.members.map(id => agentSprites?.get?.(id) || null);
    const present = sprites.filter(Boolean);
    if (present.length < 2) return;

    const governor = getActiveMarkGovernor();
    const gate = governor
        ? governor.admit(MarkTier.SECONDARY, present[0].x, present[0].y)
        : { draw: true, alpha: 1 };
    if (!gate.draw) return;

    const total = ceremony.members.length;
    const immediate = motionScale === 0;
    const color = markColor(getTeamColor(teamName).accent, lightGrade);
    ctx.save();
    const notchFill = rgba(color, Math.min(1, gate.alpha));
    const notchSeat = `rgba(20, 14, 10, ${Math.min(0.85, 0.8 * gate.alpha).toFixed(2)})`;
    for (let i = 0; i < total; i++) {
        if (!immediate && !cueNoteDue('council', teamName, i, now)) continue;
        const sprite = sprites[i];
        if (!sprite) continue;
        // At the shoes of the member the bell named. The dark seat keeps the
        // square readable over a hem, a cobble or wet grass alike.
        const left = Math.round(sprite.x) - Math.round(COUNCIL_NOTCH_SIZE / 2);
        const top = Math.round(sprite.y) + 1;
        ctx.fillStyle = notchSeat;
        ctx.fillRect(left - 1, top - 1, COUNCIL_NOTCH_SIZE + 2, COUNCIL_NOTCH_SIZE + 2);
        ctx.fillStyle = notchFill;
        ctx.fillRect(left, top, COUNCIL_NOTCH_SIZE, COUNCIL_NOTCH_SIZE);
    }

    // XP-5 — the team plate names the team: a postcard frame keeps the notches.
    if (!postcardFrame() && (immediate || cueNoteDue('council', teamName, total - 1, now))) {
        const plaza = tileToScreen(COMMAND_PLAZA);
        const centroid = present.reduce(
            (acc, sprite) => ({
                x: acc.x + sprite.x / present.length,
                y: acc.y + sprite.y / present.length,
            }),
            { x: 0, y: 0 },
        );
        const text = `${teamName} · ${total}`;
        ctx.translate(
            (centroid.x * 0.75) + (plaza.x * 0.25),
            (centroid.y * 0.75) + (plaza.y * 0.25) - COUNCIL_MARK_LIFT,
        );
        ctx.scale(1 / (zoom || 1), 1 / (zoom || 1));
        snapScreenOrigin(ctx);
        ctx.font = WORLD_DISPLAY_FONT_8;
        ctx.textAlign = 'left';
        ctx.textBaseline = 'alphabetic';
        const width = measureLabelText(ctx, text) + 12;
        const left = -Math.round(width / 2);
        // Square plate: a 1 px team-colour rim around a dark face, all fills.
        ctx.fillStyle = rgba(color, 0.8);
        ctx.fillRect(left, -7, width, 14);
        ctx.fillStyle = '#140e0a';
        ctx.fillRect(left + 1, -6, width - 2, 12);
        ctx.fillStyle = rgba(color, Math.min(1, 0.95 * gate.alpha + 0.05));
        ctx.fillText(text, left + 6, 4);
    }
    ctx.restore();
}

export function drawCouncilRings(ctx, {
    relationship,
    agentSprites,
    zoom = 1,
    now = performance.now(),
    motionScale = 1,
    lighting = null,
    lightGrade = null,
} = {}) {
    const snapshot = relationshipSnapshot(relationship);
    if (!ctx || !snapshot?.teamToMembers || !agentSprites) return;

    const boost = lightBoost(lighting);
    const plaza = tileToScreen(COMMAND_PLAZA);
    // 3.9 — council rings are declared STATIC in the motion budget ("no
    // pulse… council ring"); the ±16% sine shimmer is removed. Alpha is
    // modulated only by the slow-changing lighting boost, so the reduced-
    // motion rendering is identical.
    const governor = getActiveMarkGovernor();

    for (const [teamName, memberIds] of snapshot.teamToMembers.entries()) {
        const sprites = sortedSpritesForTeam(memberIds, agentSprites);
        if (sprites.length < 2) continue;

        const color = getTeamColor(teamName);
        const gate = governor
            ? governor.admit(MarkTier.SECONDARY, sprites[0].x, sprites[0].y)
            : { draw: true, alpha: 1 };
        if (!gate.draw) continue;
        const outline = markColor(color.accent, lightGrade);
        ctx.save();
        ctx.globalAlpha = steppedAlpha(Math.min(0.42, 0.26 * boost) * gate.alpha);

        const points = sprites.map(sprite => ({ x: sprite.x, y: sprite.y - 3 }));
        const centroid = points.reduce(
            (acc, point) => ({ x: acc.x + point.x / points.length, y: acc.y + point.y / points.length }),
            { x: 0, y: 0 },
        );
        const anchor = {
            x: (centroid.x * 0.75) + (plaza.x * 0.25),
            y: (centroid.y * 0.75) + (plaza.y * 0.25),
        };

        for (let i = 0; i < points.length; i++) {
            const point = points[i];
            const next = points[(i + 1) % points.length];
            const mid = {
                x: (point.x + next.x) / 2,
                y: (point.y + next.y) / 2,
            };
            const control = {
                x: mid.x + (anchor.x - mid.x) * 0.18,
                y: mid.y + (anchor.y - mid.y) * 0.18 - 8,
            };
            dottedCurve(ctx, point.x, point.y, control.x, control.y, next.x, next.y, { step: 2, color: outline });
        }
        ctx.restore();
    }
}

export function drawFamilyTethers(ctx, {
    relationship,
    agentSprites,
    zoom = 1,
    now = performance.now(),
    motionScale = 1,
    lighting = null,
    lightGrade = null,
    focusedSquadIds = null, readMode = false,
    projectIsoToScreen = null, // reserved; world transform already applied by caller
} = {}) {
    void projectIsoToScreen;
    const snapshot = relationshipSnapshot(relationship);
    if (!ctx || !snapshot?.parentToChildren || !agentSprites) return;

    const boost = lightBoost(lighting);
    // 3.9 — flicker snapped onto the shared 'intrinsic' pulse band; reduced
    // motion keeps the legacy static value.
    const flicker = motionScale === 0 ? 1 : 0.85 + 0.15 * pulseBand01('intrinsic', now, motionScale);
    const alpha = Math.min(0.28, Math.max(0.18, 0.22 * boost * flicker));
    // Dots march one texel per 160 ms toward the child; static under RM.
    const phase = motionScale === 0 ? 0 : Math.floor(now / 160);
    const governor = getActiveMarkGovernor();

    const view = tetherView(ctx);
    const advisorChildIds = new Set((snapshot.advisorPairs || []).map(pair => pair.advisorId));
    // W7.4 — squads (a live parent with >= 2 live children) draw their own
    // static tethers in the squad's shape and the leader's repo accent, plus
    // the leader's pennon and ground notch; every other family keeps the
    // faint marching dots.
    const squads = resolveSquads(snapshot.parentToChildren, agentSprites);
    const squadByParent = new Map(squads.map(squad => [squad.parentId, squad]));

    for (const [parentId, childIds] of snapshot.parentToChildren.entries()) {
        const parent = agentSprites.get(parentId);
        if (!parent || parent.isArrivalPending?.()) continue;
        const squad = squadByParent.get(parentId) || null;
        const focused = focusedSquadIds?.has(parentId);
        const promoted = focused || readMode;
        const trim = focused ? '#e0b66b' : squad
            ? markColor(squadAccent(parent), lightGrade)
            : markColor(parent._providerTrimColor?.() || parent.providerTrimColor || '#8b8b9e', lightGrade);
        const keyline = squad ? markColor('#1c130d', lightGrade) : null;
        // FK-3 — a squad is one mark: admitted once at the leader's feet, so
        // the region counter limits squads, never one squad's own cords.
        const origin = squad && squadFoot(parent);
        let squadGate = squad && governor && !promoted
            ? governor.admit(MarkTier.SECONDARY, origin.x, origin.y)
            : { draw: true, alpha: 1 };
        // The selected or hovered leader's squad always draws, at the
        // secondary cap, however full its region already is.
        if (squad && governor && !promoted && (parent.selected || parent.hovered)) {
            const cap = markPolicyFor(MarkTier.SECONDARY, governor.pressureLevel).alphaCap;
            if (!squadGate.draw || squadGate.alpha < cap) squadGate = { draw: true, alpha: cap };
        }

        if (squad) {
            if (!squadGate.draw) continue;
            const corded = promoted ? null : squadCordChildIds(parent, squad.childIds, agentSprites);
            const cords = [];
            const feet = [origin];
            for (const id of squad.childIds) {
                const child = agentSprites.get(id);
                const end = squadFoot(child);
                feet.push(end);
                if (advisorChildIds.has(id) || !crossesView(origin, end, view)) continue;
                end.priority = cordPriority(child);
                if (corded && !corded.has(id)) {
                    // A nearer cluster mate must not hide an urgent or selected
                    // child in a large squad. Keep the usual near-pair rule.
                    if (squad.childIds.length <= MAX_SQUAD_CORDS || end.priority < 2) continue;
                    if (tileGap(parent, child) < NEAR_PAIR_TILES) continue;
                }
                cords.push(end);
            }
            if (!cords.length) continue;

            // Even uncorded members and advisors break a cord underfoot.
            const clear = footprintGrid(feet);
            ctx.save();
            ctx.globalAlpha = focused ? 1 : steppedAlpha(SQUAD_TETHER_ALPHA * Math.min(1.2, boost) * squadGate.alpha);
            const lit = [];
            for (const end of limitCords(origin, cords)) {
                patternLine(ctx, origin, end, SQUAD_TETHER_PATTERNS[squad.shape], trim, keyline, clear, view, lit);
            }
            ctx.restore();
            continue;
        }

        for (const childId of childIds) {
            // Advisor pairs get their own explicit tether pass below.
            if (advisorChildIds.has(childId)) continue;
            const child = agentSprites.get(childId);
            if (!child || child.isArrivalPending?.()) continue;

            const start = { x: parent.x, y: parent.y - 6 };
            const end = { x: child.x, y: child.y - 6 };
            // The quadratic control point can lift the arc by up to 28 texels.
            if (view && (Math.max(start.x, end.x) < view.left || Math.min(start.x, end.x) > view.right
                || Math.max(start.y, end.y) < view.top || Math.min(start.y, end.y) - 28 > view.bottom)) continue;
            const dx = end.x - start.x;
            const dy = end.y - start.y;
            const dist = Math.hypot(dx, dy);
            if (dist < 1) continue;
            const gate = !promoted && governor
                ? governor.admit(MarkTier.SECONDARY, start.x, start.y)
                : { draw: true, alpha: 1 };
            if (!gate.draw) continue;
            const control = {
                x: (start.x + end.x) / 2,
                y: (start.y + end.y) / 2 - Math.min(28, dist * 0.18),
            };

            ctx.save();
            ctx.globalAlpha = focused ? 1 : steppedAlpha(alpha * gate.alpha);
            dottedCurve(ctx, start.x, start.y, control.x, control.y, end.x, end.y, { step: 4, phase, color: trim });
            ctx.restore();
        }
    }

    // The standards: drawn after the tethers so no cord crosses a pennon.
    for (const squad of squads) {
        const leader = agentSprites.get(squad.parentId);
        const accent = markColor(squadAccent(leader), lightGrade);
        const keyline = markColor('#1c130d', lightGrade);
        const outline = markColor(scaleHex(squadAccent(leader), NOTCH_OUTLINE_STEP), lightGrade);
        ctx.save();
        ctx.globalAlpha = 1;
        // FK-3 — membership reads on every body at any squad size: the same
        // static notch under the leader and under each live member.
        drawSquadNotch(ctx, leader.x, leader.y, accent, keyline, outline);
        for (const childId of squad.childIds) {
            const member = agentSprites.get(childId);
            if (member) drawSquadNotch(ctx, member.x, member.y, accent, keyline, outline);
        }
        const side = squadPennonSide(leader, agentSprites);
        const poleX = snap(leader.x) + side * (bodyHalfWidth(leader) + SQUAD_PENNON_GAP);
        drawSquadPennon(ctx, poleX, snap(leader.y) + 1, {
            facing: side,
            accent,
            shade: markColor(scaleHex(squadAccent(leader), 0.62), lightGrade),
            device: markColor('#efe6cf', lightGrade),
            rim: keyline,
            pole: markColor('#5a3d26', lightGrade),
            deviceIndex: squad.shape % SQUAD_DEVICES.length,
        });
        ctx.restore();
    }
}

/**
 * Explicit advisor link: an omp advisor thread is bound to the session it
 * counsels. Unlike the faint dashed family tethers this is a solid, brighter
 * cord in the advisor's trim colour with a mote travelling advisor → parent
 * (counsel flowing to the advisee), so the pairing reads at a glance.
 */
export function drawAdvisorTethers(ctx, {
    relationship,
    agentSprites,
    zoom = 1,
    now = performance.now(),
    motionScale = 1,
    lighting = null,
    lightGrade = null,
} = {}) {
    const snapshot = relationshipSnapshot(relationship);
    const pairs = snapshot?.advisorPairs;
    if (!ctx || !Array.isArray(pairs) || !pairs.length || !agentSprites) return;

    const boost = lightBoost(lighting);
    const pulse = motionScale === 0 ? 1 : 0.82 + 0.18 * pulseBand01('intrinsic', now, motionScale, 0.9);
    const alpha = Math.min(0.55, Math.max(0.3, 0.42 * boost * pulse));
    const governor = getActiveMarkGovernor();

    for (const pair of pairs) {
        const advisor = agentSprites.get(pair.advisorId);
        const parent = agentSprites.get(pair.parentId);
        if (!advisor || !parent) continue;
        if (advisor.isArrivalPending?.() || parent.isArrivalPending?.()) continue;

        const start = { x: advisor.x, y: advisor.y - 8 };
        const end = { x: parent.x, y: parent.y - 8 };
        const dist = Math.hypot(end.x - start.x, end.y - start.y);
        if (dist < 1) continue;
        const gate = governor
            ? governor.admit(MarkTier.SECONDARY, start.x, start.y)
            : { draw: true, alpha: 1 };
        if (!gate.draw) continue;

        const trim = markColor(advisor._providerTrimColor?.() || advisor.providerTrimColor || '#ffd76a', lightGrade);
        const control = {
            x: (start.x + end.x) / 2,
            y: (start.y + end.y) / 2 - Math.min(34, dist * 0.22),
        };

        ctx.save();
        ctx.globalAlpha = steppedAlpha(alpha * gate.alpha);
        dottedCurve(ctx, start.x, start.y, control.x, control.y, end.x, end.y, { step: 2, color: trim });

        // Counsel mote riding the curve toward the parent in 12 texel steps
        // (a 2×2 texel, as the talk mote); static midpoint bead under reduced
        // motion so the link stays marked.
        const t = motionScale === 0 ? 0.5 : Math.floor(((now % TALK_MOTE_PERIOD_MS) / TALK_MOTE_PERIOD_MS) * 12) / 12;
        const inv = 1 - t;
        const moteX = inv * inv * start.x + 2 * inv * t * control.x + t * t * end.x;
        const moteY = inv * inv * start.y + 2 * inv * t * control.y + t * t * end.y;
        ctx.globalAlpha = steppedAlpha(Math.min(0.85, (alpha + 0.3) * gate.alpha));
        ctx.fillStyle = trim;
        ctx.fillRect(Math.round(moteX) - 1, Math.round(moteY) - 1, 2, 2);
        ctx.restore();
    }
}

/**
 * Warm tethers between idle allies that the village has long paired up.
 * Unlike family tethers (which read the live relationship snapshot), this
 * takes a precomputed list of `{ a, b }` sprite pairs from the renderer's
 * affinity proximity pass, so no per-frame affinity scan happens here.
 */
export function drawAllyTethers(ctx, {
    pairs,
    zoom = 1,
    now = performance.now(),
    motionScale = 1,
    lighting = null,
    lightGrade = null,
} = {}) {
    if (!ctx || !Array.isArray(pairs) || !pairs.length) return;

    const boost = lightBoost(lighting);
    // 3.9 — pulse snapped onto the shared 'intrinsic' band (detuned from the
    // family-tether claim); reduced motion keeps the legacy static value.
    const pulse = motionScale === 0 ? 1 : 0.78 + 0.22 * pulseBand01('intrinsic', now, motionScale, 1.1);
    const alpha = Math.min(0.26, Math.max(0.16, 0.2 * boost * pulse));
    const governor = getActiveMarkGovernor();

    for (const pair of pairs) {
        const a = pair?.a;
        const b = pair?.b;
        if (!a || !b || a === b) continue;
        if (a.isArrivalPending?.() || b.isArrivalPending?.()) continue;

        const start = { x: a.x, y: a.y - 4 };
        const end = { x: b.x, y: b.y - 4 };
        const dx = end.x - start.x;
        const dy = end.y - start.y;
        const dist = Math.hypot(dx, dy);
        if (dist < 1) continue;
        const gate = governor
            ? governor.admit(MarkTier.SECONDARY, start.x, start.y)
            : { draw: true, alpha: 1 };
        if (!gate.draw) continue;
        const color = markColor(THEME.ally || '#f0b27a', lightGrade);
        const control = {
            x: (start.x + end.x) / 2,
            y: (start.y + end.y) / 2 - Math.min(22, dist * 0.16),
        };

        ctx.save();
        ctx.globalAlpha = steppedAlpha(alpha * gate.alpha);
        dottedCurve(ctx, start.x, start.y, control.x, control.y, end.x, end.y, { step: 3, color });
        ctx.restore();
    }
}

// The pairs whose sessions acted last keep their arcs. `lastSessionActivity`
// is the session's own activity time; `lastActive` is only the last
// WebSocket touch, which every message stamps on every agent (VB-14).
export function prioritizedChatPairs(pairs, agentSprites) {
    return [...(pairs || [])]
        .sort((a, b) => {
            const aTime = Math.max(
                agentSprites?.get?.(a.aId)?.agent?.lastSessionActivity || 0,
                agentSprites?.get?.(a.bId)?.agent?.lastSessionActivity || 0,
            );
            const bTime = Math.max(
                agentSprites?.get?.(b.aId)?.agent?.lastSessionActivity || 0,
                agentSprites?.get?.(b.bId)?.agent?.lastSessionActivity || 0,
            );
            return bTime - aTime;
        })
        .slice(0, MAX_TALK_ARCS);
}

// 3.9 — priority-ordered admission. Talk arcs are the highest-value SECONDARY
// marks but draw LAST (above sprites), so in draw order they were the first to
// cull in a busy region. WorldFrameRenderer calls admitTalkArcMarks() before
// the ring/tether passes; it admits the frame's talk marks up front and caches
// the gates, which drawTalkArcs() then replays instead of admitting late.
// Gates are re-admitted every frame (keyed on the governor's frame counter),
// so this is a pure admission reorder — no persistent budget, and a caller
// that skips the pre-pass gets the legacy admit-on-draw behavior.
const _talkArcGates = new Map();
let _talkArcGateFrame = -1;

export function admitTalkArcMarks({ relationship, agentSprites } = {}) {
    const governor = getActiveMarkGovernor();
    if (!governor) return;
    const snapshot = relationshipSnapshot(relationship);
    if (!snapshot || !agentSprites) return;
    if (_talkArcGateFrame === governor._frame) return;
    _talkArcGates.clear();

    for (const pair of prioritizedChatPairs(snapshot.chatPairs, agentSprites)) {
        const a = agentSprites.get(pair.aId);
        const b = agentSprites.get(pair.bId);
        if (!a || !b || a.isArrivalPending?.() || b.isArrivalPending?.()) continue;
        if (tileGap(a, b) < NEAR_PAIR_TILES) continue;
        _talkArcGates.set(`talk:${pair.aId}:${pair.bId}`, governor.admit(MarkTier.SECONDARY, a.x, a.y - 18));
    }

    _talkArcGateFrame = governor._frame;
}

function preAdmittedGate(governor, key) {
    if (!governor || _talkArcGateFrame !== governor._frame) return null;
    return _talkArcGates.get(key) || null;
}

export function drawTalkArcs(ctx, {
    relationship,
    agentSprites,
    zoom = 1,
    now = performance.now(),
    motionScale = 1,
    lighting = null,
    lightGrade = null,
} = {}) {
    if (!ctx || !agentSprites) return;
    // 5.3 — the gather roll call shares this above-the-bodies pass; it is not a
    // chat arc and must draw even when nobody is talking.
    drawGatherRollCall(ctx, { agentSprites, zoom, now, motionScale, lightGrade });

    const snapshot = relationshipSnapshot(relationship);
    if (!snapshot?.chatPairs) return;

    const boost = lightBoost(lighting);
    // 3.9 — shimmer snapped onto the shared 'working' band; reduced motion
    // keeps the legacy static value.
    const shimmer = motionScale === 0 ? 1 : 0.55 + 0.2 * pulseBand01('working', now, motionScale);
    const alpha = Math.min(0.95, shimmer * boost);
    const governor = getActiveMarkGovernor();

    for (const pair of prioritizedChatPairs(snapshot.chatPairs, agentSprites)) {
        const a = agentSprites.get(pair.aId);
        const b = agentSprites.get(pair.bId);
        if (!a || !b || a.isArrivalPending?.() || b.isArrivalPending?.()) continue;
        // Face to face, the two bubbles already say it: an arc between bodies
        // a tile apart only crosses their chests as loose gold dots.
        if (tileGap(a, b) < NEAR_PAIR_TILES) continue;

        const start = { x: a.x, y: a.y - 18 };
        const end = { x: b.x, y: b.y - 18 };
        const dx = end.x - start.x;
        const dy = end.y - start.y;
        const dist = Math.hypot(dx, dy);
        const gate = preAdmittedGate(governor, `talk:${pair.aId}:${pair.bId}`)
            || (governor
                ? governor.admit(MarkTier.SECONDARY, start.x, start.y)
                : { draw: true, alpha: 1 });
        if (!gate.draw) continue;
        const control = {
            x: (start.x + end.x) / 2,
            y: (start.y + end.y) / 2 - Math.min(60, dist * 0.35),
        };

        const arcColor = markColor(THEME.chatting || '#f2d36b', lightGrade);

        // W-F14 — snapped art-pixel dots along the arc (EffectStamps), not an
        // AA stroke; the travelling mote is a 2×2 texel that steps along it.
        // Reduced motion keeps the static dotted arc.
        ctx.save();
        ctx.globalAlpha = Math.min(1, alpha * gate.alpha);
        dottedCurve(ctx, start.x, start.y, control.x, control.y, end.x, end.y, { step: 4, color: arcColor });
        if (motionScale !== 0) {
            const t = Math.floor(((now % TALK_MOTE_PERIOD_MS) / TALK_MOTE_PERIOD_MS) * 12) / 12;
            const mt = 1 - t;
            const mx = mt * mt * start.x + 2 * mt * t * control.x + t * t * end.x;
            const my = mt * mt * start.y + 2 * mt * t * control.y + t * t * end.y;
            ctx.globalAlpha = Math.min(1, (0.55 + alpha) * gate.alpha);
            ctx.fillStyle = arcColor;
            ctx.fillRect(Math.round(mx) - 1, Math.round(my) - 1, 2, 2);
        }
        ctx.restore();
    }
}
