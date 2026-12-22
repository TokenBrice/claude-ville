// No standing place covers a tall static prop, procedural ones included.
import assert from 'node:assert/strict';
import test from 'node:test';

import { CIVIC_FURNITURE } from '../../claudeville/src/presentation/character-mode/CivicMasonry.js';
import { STONE_PINES } from '../../claudeville/src/presentation/character-mode/CoastalGardens.js';
import { standsOnFixture } from '../../claudeville/src/presentation/character-mode/VisitTileAllocator.js';
import { TILE_HEIGHT, TILE_WIDTH } from '../../claudeville/src/config/constants.js';
import { DISTRICT_PROPS } from '../../claudeville/src/config/scenery.js';

// A body `dy` world px below the prop's foot (negative: behind it).
const covers = ({ tileX, tileY }, dy) => standsOnFixture(
    (tileX - tileY) * TILE_WIDTH / 2, (tileX + tileY) * TILE_HEIGHT / 2 + dy);

test('cypress planters, stone pines, the handcart and the fountain are fixtures', () => {
    const cypresses = CIVIC_FURNITURE.filter(([kind]) => kind === 'cypress');
    assert.equal(cypresses.length, 3);
    for (const [, tileX, tileY] of cypresses) assert.ok(covers({ tileX, tileY }, 0), `cypress ${tileX}`);
    for (const pine of STONE_PINES) assert.ok(covers(pine, 0), `pine ${pine.tileX}`);
    for (const id of ['prop.handcart', 'prop.plazaFountain']) {
        const props = DISTRICT_PROPS.filter(prop => prop.id === id);
        assert.ok(props.length, id);
        for (const prop of props) assert.ok(covers(prop, TILE_HEIGHT), id);
    }
});
