import test from 'node:test';
import { PHENOLOGY_STAGES } from '../../claudeville/src/presentation/character-mode/SeasonalAmbience.js';
import { measureGround } from './ground-bake-timing.test.mjs';

const tiles = (x0, x1, y0, y1) => {
    const out = new Set();
    for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) out.add(`${x},${y}`);
    return out;
};
const stage = (id) => PHENOLOGY_STAGES.find((row) => row.id === id);

test('ground bake slice timing in every season', t => {
    const report = [];
    for (const [season, id] of [['winter', 'winter'], ['spring', 'spring-bare'], ['spring', 'spring'], ['autumn', 'fall-5']]) {
        const longest = measureGround(t, {
            townSquareTiles: tiles(14, 17, 18, 21),
            mainAvenueTiles: tiles(17, 23, 17, 19),
            avenueTiles: tiles(17, 23, 17, 19),
            _terrainSeason: season,
            _terrainPhenology: stage(id),
        }, id);
        report.push(`${id} ${longest.toFixed(2)} ms`);
    }
    t.diagnostic(`longest slice: ${report.join(', ')}`);
});
