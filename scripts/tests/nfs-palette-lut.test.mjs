import assert from 'node:assert/strict';
import test from 'node:test';

import palettes from '../../claudeville/assets/sprites/characters/roster-palettes.json' with { type: 'json' };
import {
    AgentPaletteLutTable, PALETTE_LUT_HEIGHT, PALETTE_LUT_WIDTH, paletteIdentity, writePaletteRow,
} from '../../claudeville/src/presentation/character-mode/AgentLayerRecords.js';
import { createRecordStaging, stageGpuRecords } from '../../claudeville/src/presentation/character-mode/gpu/GpuRecordLayout.js';
import { packGpuAgentFrameAtlas } from '../../claudeville/src/presentation/character-mode/gpu/GpuSceneBuilder.js';
import { buildStableGpuBatches } from '../../claudeville/src/presentation/character-mode/gpu/GpuWorldPolicy.js';

const FIRST_ROW = 4;
const CAPACITY = PALETTE_LUT_HEIGHT - FIRST_ROW;
const ROW_BYTES = PALETTE_LUT_WIDTH * 4;
const models = Object.keys(palettes.models).filter(id => palettes.models[id].trimAnchors.length);

// Distinct models, crowd variants and team trims, as a large village has.
function identities(count, offset = 0) {
    return Array.from({ length: count }, (_, i) => {
        const n = i + offset;
        const trim = `#${(0x204060 + n * 257).toString(16).padStart(6, '0')}`;
        return paletteIdentity(models[n % models.length], n % 12, trim);
    });
}

function assertRowBytes(table, row, identity) {
    const expected = new Uint8Array(ROW_BYTES);
    writePaletteRow(expected, identity);
    assert.deepEqual(table.data.subarray(row * ROW_BYTES, (row + 1) * ROW_BYTES), expected, `row ${row}`);
}

test('500 distinct identities get their own rows with no overflow, stable across frames', () => {
    const table = new AgentPaletteLutTable();
    const firelight = table.data.slice(0, FIRST_ROW * ROW_BYTES);
    const crowd = identities(500);
    assert.equal(new Set(crowd.map(({ key }) => key)).size, 500);
    const rows = crowd.map(identity => table.rowFor(identity));
    assert.equal(rows.filter(row => row === 0).length, 0, 'overflows');
    assert.equal(new Set(rows).size, 500);
    assert.ok(rows.every(row => Number.isInteger(row) && row >= FIRST_ROW && row < PALETTE_LUT_HEIGHT));
    crowd.forEach((identity, i) => assertRowBytes(table, rows[i], identity));
    assert.deepEqual(table.data.slice(0, FIRST_ROW * ROW_BYTES), firelight, 'firelight rows are untouched');

    const revision = table.revision;
    table.used.clear();
    assert.deepEqual(crowd.map(identity => table.rowFor(identity)), rows);
    assert.equal(table.revision, revision, 'a steady crowd uploads nothing');
});

test('all 1,020 identity rows fill, then only rows idle this frame are reused', () => {
    const table = new AgentPaletteLutTable();
    assert.equal(CAPACITY, 1020);
    assert.equal(table.data.length, PALETTE_LUT_WIDTH * PALETTE_LUT_HEIGHT * 4);
    const crowd = identities(CAPACITY);
    const rows = crowd.map(identity => table.rowFor(identity));
    assert.deepEqual(rows, Array.from({ length: CAPACITY }, (_, i) => i + FIRST_ROW));
    const [first, second] = identities(2, CAPACITY);
    assert.equal(table.rowFor(first), 0, 'a full frame evicts nobody');

    table.used.clear();
    assert.equal(table.rowFor(crowd[0]), rows[0]);
    assert.equal(table.rowFor(first), rows[1], 'the least recently used idle row');
    assert.equal(table.rowFor(second), rows[2]);
    assertRowBytes(table, rows[1], first);
    assertRowBytes(table, rows[0], crowd[0]);
    assert.equal(table.rows.size, CAPACITY);
});

// The row must survive record normalization and the uint16 staging, or
// identities past a narrower clamp all sample one villager's colours.
test('every row reaches the staged GPU instance intact', () => {
    const source = { width: 92, height: 92 };
    // `sharedLayer` keeps the records off the canvas atlas, and an overflow
    // would need a 2D canvas, so this throws in Node if any row is refused.
    const records = identities(CAPACITY).map((identity, i) => ({
        id: `agent:${i}`, sharedLayer: true, paletteIdentity: identity, source, textureKey: 'body',
        x: i, y: 0, width: 92, height: 92, sw: 92, sh: 92,
    }));
    packGpuAgentFrameAtlas(null, records);
    const rows = records.map(record => record.recolorRow);
    assert.equal(new Set(rows).size, CAPACITY);
    assert.equal(Math.max(...rows), PALETTE_LUT_HEIGHT - 1);

    const staging = createRecordStaging();
    const batches = buildStableGpuBatches(records);
    const bytes = stageGpuRecords(batches, staging, { fullTail: true });
    const stride = bytes / records.length / 2;
    assert.equal(stride, 36);
    const staged = records.map((_, i) => staging.u16[i * stride + 26]);
    assert.deepEqual(staged, rows);
});
