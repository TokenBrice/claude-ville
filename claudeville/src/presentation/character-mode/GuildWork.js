// Live guild relationships. A project, a shared parent or an old file
// observation alone says nothing about who is working together now.
import { isWaitingOnCrew } from '../../domain/services/StatusResolver.js';
import { placedBuildingForTool } from '../../domain/services/ToolIdentity.js';
import { isImplicitSessionTeam } from '../shared/TeamColor.js';
import { tileToWorld } from './Projection.js';
import { supportHeight, VILLAGE_SURFACES } from './SurfaceProjection.js';

export function presentWorker(sprite) {
    const a = sprite?.agent;
    return !!a?.id && !a.isDeparted && a.departedAt == null && !a.resident
        && !a.signalStale && a.freshness?.state !== 'stale' && a.freshness?.state !== 'unavailable'
        && !sprite.leaving && !sprite._archiveAnim && !sprite.isArrivalPending?.()
        && Number.isFinite(sprite.x) && Number.isFinite(sprite.y);
}

export function activeAt(sprite, building) {
    const a = sprite?.agent;
    return presentWorker(sprite) && a.status === 'working' && !!a.currentTool
        && !isWaitingOnCrew(a) && !sprite.chatting && !sprite.chatPartner && !sprite.visitRole
        && placedBuildingForTool(a.currentTool, a.currentToolInput, a) === building;
}

function recentPair(edge, a, b, now) {
    if (edge?.overlapKind !== 'concurrent' || typeof edge.path !== 'string' || !edge.path.trim() || !Array.isArray(edge.agents)
        || !edge.agents.includes(a.id) || !edge.agents.includes(b.id)
        || !Array.isArray(edge.observations)) return false;
    const left = edge.observations.find(o => o?.agentId === a.id);
    const right = edge.observations.find(o => o?.agentId === b.id);
    for (const o of [left, right]) {
        if (!Number.isFinite(o?.at) || o.at <= 0 || o.at > now || now - o.at > 60_000
            || (o.op !== 'write' && o.op !== 'read')) return false;
    }
    return left.op === 'write' || right.op === 'write';
}

export function workTogether(a, b, now) {
    if (!a?.id || !b?.id || a.id === b.id) return false;
    const project = a.projectPath || a.project;
    if (!project || project === '_unknown' || project !== (b.projectPath || b.project)) return false;
    if (typeof a.teamName === 'string' && a.teamName.trim() && a.teamName === b.teamName && !isImplicitSessionTeam(a.teamName, [a, b])) return true;
    // Each owner receives the canonical collision. Check the two actual
    // observations even in a many-party collision with multiple readers.
    if (!Array.isArray(a.collisions) || !Array.isArray(b.collisions)) return false;
    return a.collisions.some(edge => edge?.project === project && recentPair(edge, a, b, now)
        && b.collisions.some(other => other?.path === edge.path && other.project === project
            && recentPair(other, a, b, now)));
}

// Pairs on level paving, away from lecterns, quayside cargo and stair lips.
// Anchor the board nine art pixels toward the camera from the line of feet.
// Coordinates (rather than array indices) keep a changed visit plan inert.
function site(building, ax, ay, bx, by) {
    const left = { tileX: ax, tileY: ay };
    const right = { tileX: bx, tileY: by };
    const center = { x: (ax + bx) / 2 + 9 / 32, y: (ay + by) / 2 + 9 / 32 };
    const foot = tileToWorld(center);
    return { building, left, right, center, foot, wide: bx - ax === 2 };
}

export const WORKTABLE_SITES = Object.freeze([
    site('forge', 27, 29, 28, 29),
    site('archive', 9, 17, 9, 16),
    site('command', 14, 19, 15, 19),
    site('taskboard', 23, 37, 25, 37),
    site('taskboard', 25, 37, 27, 37),
    site('portal', 2, 34, 4, 34),
    site('portal', 4, 34, 6, 34),
    site('harbor', 29, 20, 30, 20),
    site('harbor', 28, 20, 29, 20),
]);

export function samePlace(a, b) {
    return a?.tileX === b.tileX && a?.tileY === b.tileY;
}

export function levelSite(site, surfaces = VILLAGE_SURFACES) {
    const h = supportHeight(site.center.x, site.center.y, surfaces);
    return Number.isFinite(h) && supportHeight(site.left.tileX, site.left.tileY, surfaces) === h
        && supportHeight(site.right.tileX, site.right.tileY, surfaces) === h;
}

function planted(sprite, building, place) {
    const visit = sprite?._lastVisitMeta;
    if (sprite?.behavior?.building !== building || !Number.isFinite(sprite.behavior.arrivedAt) || sprite.moving
        || !samePlace(sprite.behavior.targetTile, place) || !visit?.reservationId
        || sprite._lastReservationId !== visit.reservationId || visit.overflow || visit.scenic || visit.line || !activeAt(sprite, building)) return false;
    const foot = tileToWorld(place);
    return Math.abs(sprite.x - foot.x) <= 4 && Math.abs(sprite.y - foot.y) <= 3;
}

export function tableStillShared({ site, left, right }, now) {
    return planted(left, site.building, site.left) && planted(right, site.building, site.right)
        && workTogether(left.agent, right.agent, now);
}

// Reconcile on the ordinary landmark tick. Keep one table per district and
// no more than three groups, even in a crowd. Never route or move a sprite.
export function sharedTables(sprites, now) {
    const tables = [];
    if (sprites.length < 2) return tables;
    for (const site of WORKTABLE_SITES) {
        if (tables.some(t => t.site.building === site.building)) continue;
        const left = sprites.find(s => planted(s, site.building, site.left));
        if (!left) continue;
        const right = sprites.find(s => planted(s, site.building, site.right));
        if (!right || !workTogether(left.agent, right.agent, now) || !levelSite(site)) continue;
        tables.push({ site, left, right });
        if (tables.length === 3) break;
    }
    return tables;
}
