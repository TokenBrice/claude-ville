import { MAP_SIZE } from '../../config/constants.js';
import { AgentSprite } from './AgentSprite.js';
import { worldTileX, worldTileY } from './Projection.js';

export function waypointFloorAt(sprite, x, y) {
    const head = sprite.waypoints?.[0];
    return head?.surfaceId != null && Math.round(worldTileX(head.x, head.y)) === Math.round(x)
        && Math.round(worldTileY(head.x, head.y)) === Math.round(y) ? head.surfaceId : undefined;
}

export class WorldAgentSprite extends AgentSprite {
    setTilePosition(x, y, saved = {}) {
        const registry = this.pathfinder?.surfaceRegistry;
        const landing = saved.surfaceId == null && registry?.resolveLegacySurface(x, y, saved);
        this.surfaceId = landing?.surfaceId ?? saved.surfaceId ?? 0;
        super.setTilePosition(landing?.fallback ? landing.tx : x, landing?.fallback ? landing.ty : y);
    }

    _surfaceIdAt(x, y) {
        const tx = Math.round(x), ty = Math.round(y);
        if (tx < 0 || ty < 0 || tx >= MAP_SIZE || ty >= MAP_SIZE) return 0;
        const list = this.pathfinder?.surfaceRegistry?.getTileSurfacesByIndex(ty * MAP_SIZE + tx);
        if (!list?.length) return 0;
        if (list.length === 1) return list[0].id;
        return waypointFloorAt(this, x, y) ?? this.surfaceId ?? this.agent?.position?.surfaceId ?? 0;
    }

    _screenToTile(x, y) {
        const tile = super._screenToTile(x, y);
        tile.surfaceId = this._surfaceIdAt(tile.tileX, tile.tileY);
        if (x === this.x && y === this.y) this.surfaceId = tile.surfaceId;
        return tile;
    }

    _keepBridgeLanes(path, start) {
        super._keepBridgeLanes(path, start);
        for (let i = 0; i < this.waypoints.length; i++) this.waypoints[i].surfaceId = path[i].surfaceId;
    }

    storeWalkPosition() {
        const position = this.agent.position;
        position.tileX = worldTileX(this.x, this.y);
        position.tileY = worldTileY(this.x, this.y);
        position.surfaceId = this.surfaceId = this._surfaceIdAt(position.tileX, position.tileY);
    }

    _currentBridgeLift() {
        const x = worldTileX(this.x, this.y), y = worldTileY(this.x, this.y);
        this.surfaceId = this._surfaceIdAt(x, y);
        return this.getBridgeLift?.(x, y, this.surfaceId) ?? 0;
    }

    _isScreenSegmentWalkable(x0, y0, x1, y1) {
        if (this.pathfinder?.surfaceRegistry) {
            const ax = worldTileX(x0, y0), ay = worldTileY(x0, y0);
            const bx = worldTileX(x1, y1), by = worldTileY(x1, y1);
            if (!this.pathfinder.surfaceSegmentClear(ax, ay, bx, by, this._surfaceIdAt(ax, ay),
                waypointFloorAt(this, bx, by))) return false;
        }
        return super._isScreenSegmentWalkable(x0, y0, x1, y1);
    }

    _thoughtOwnsHead() {
        return this.theatreMode || super._thoughtOwnsHead();
    }

    _drawToolGlyphBadge(ctx, top) {
        return !this.theatreMode && super._drawToolGlyphBadge(ctx, top);
    }
}
