import assert from 'node:assert/strict';
import { test } from 'node:test';
import { strideSteer } from '../../claudeville/src/presentation/character-mode/CrowdStepper.js';

test('strideSteer reuses its output and tries a walkable axis after a blocked proposal', () => {
    const sprite = {};
    const desc = { sprite, x: 10, y: 20 };
    const pools = { scratchSteer: { x: 0, y: 0 }, frameWalkClamps: 0 };
    const renderer = {
        _isSpritePositionWalkable(body, x, y) {
            assert.equal(body, sprite);
            return x === 14 && y === desc.y;
        },
    };

    const result = strideSteer(renderer, pools, desc, 14, 23);
    assert.equal(result, pools.scratchSteer);
    assert.deepEqual(result, { x: 14, y: 20 });
    assert.equal(pools.frameWalkClamps, 1);

    sprite._stopLookActiveMs = 1;
    assert.equal(strideSteer(renderer, pools, desc, 14, 23), null);
    assert.equal(pools.frameWalkClamps, 1);
});
