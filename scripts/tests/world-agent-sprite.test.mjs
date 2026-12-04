import assert from 'node:assert/strict';
import { test } from 'node:test';

import { MAP_SIZE } from '../../claudeville/src/config/constants.js';
import { tileToWorld } from '../../claudeville/src/presentation/character-mode/Projection.js';
import { WorldAgentSprite } from '../../claudeville/src/presentation/character-mode/WorldAgentSprite.js';

function makeSprite(options = {}) {
    return new WorldAgentSprite({ id: 'walker', position: { tileX: 9, tileY: 11 } }, {
        deferInitialTarget: true,
        ...options,
    });
}

test('restores legacy saves with a relocated landing and preserves explicit surface IDs', () => {
    const saved = { height: 3 };
    const sprite = makeSprite({
        pathfinder: {
            surfaceRegistry: {
                resolveLegacySurface(x, y, hints) {
                    assert.deepEqual([x, y, hints], [9, 11, saved]);
                    return { surfaceId: 2, fallback: true, tx: 10, ty: 12 };
                },
            },
        },
    });

    sprite.setTilePosition(9, 11, saved);
    assert.deepEqual({ x: sprite.x, y: sprite.y }, tileToWorld(10, 12));
    assert.equal(sprite.surfaceId, 2);

    sprite.setTilePosition(13, 15, { surfaceId: 4 });
    assert.deepEqual({ x: sprite.x, y: sprite.y }, tileToWorld(13, 15));
    assert.equal(sprite.surfaceId, 4);
});

test('bridge lift, screen picking and walk saves use the active waypoint floor', () => {
    const sprite = makeSprite({
        pathfinder: {
            surfaceRegistry: {
                getTileSurfacesByIndex(index) {
                    return index === 11 * MAP_SIZE + 9 ? [{ id: 0 }, { id: 3 }] : [];
                },
            },
        },
        getBridgeLift(x, y, surfaceId) {
            assert.deepEqual([x, y, surfaceId], [9, 11, 3]);
            return 6;
        },
    });
    sprite.setTilePosition(9, 11, { surfaceId: 0 });
    sprite.waypoints = [{ ...tileToWorld(9, 11), surfaceId: 3 }];

    assert.equal(sprite._currentBridgeLift(), 6);
    assert.equal(sprite.surfaceId, 3);
    assert.deepEqual(sprite._screenToTile(sprite.x, sprite.y), { tileX: 9, tileY: 11, surfaceId: 3 });
    sprite.storeWalkPosition();
    assert.deepEqual(sprite.agent.position, { tileX: 9, tileY: 11, surfaceId: 3 });
});

test('route clearance checks both endpoint floors before checking walkability', () => {
    let surfaceClear = false;
    let pointClear = true;
    let pointChecks = 0;
    const start = tileToWorld(9, 11);
    const end = tileToWorld(10, 11);
    const sprite = makeSprite({
        pathfinder: {
            surfaceRegistry: { getTileSurfacesByIndex: () => [{ id: 0 }, { id: 2 }] },
            surfaceSegmentClear(...route) {
                assert.deepEqual(route, [9, 11, 10, 11, 2, 3]);
                return surfaceClear;
            },
        },
        isPointWalkable() {
            pointChecks++;
            return pointClear;
        },
    });
    sprite.setTilePosition(9, 11, { surfaceId: 2 });
    sprite.waypoints = [{ ...end, surfaceId: 3 }];

    assert.equal(sprite._isScreenSegmentWalkable(start.x, start.y, end.x, end.y), false);
    assert.equal(pointChecks, 0);

    surfaceClear = true;
    assert.equal(sprite._isScreenSegmentWalkable(start.x, start.y, end.x, end.y), true);
    assert.ok(pointChecks > 0);
    pointClear = false;
    assert.equal(sprite._isScreenSegmentWalkable(start.x, start.y, end.x, end.y), false);
});

test('theatre reserves the head and skips the normal tool badge path', () => {
    const sprite = makeSprite();
    let badgeChecks = 0;
    sprite._inPlanMode = () => {
        badgeChecks++;
        return false;
    };

    sprite.theatreMode = false;
    assert.equal(sprite._thoughtOwnsHead(), false);
    assert.equal(sprite._drawToolGlyphBadge(null, 10), false);
    assert.equal(badgeChecks, 1);

    sprite.theatreMode = true;
    assert.equal(sprite._thoughtOwnsHead(), true);
    assert.equal(sprite._drawToolGlyphBadge(null, 10), false);
    assert.equal(badgeChecks, 1);
});
