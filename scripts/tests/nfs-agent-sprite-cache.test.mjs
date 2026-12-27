import test from 'node:test';
import assert from 'node:assert/strict';

import { AgentStatus } from '../../claudeville/src/domain/value-objects/AgentStatus.js';
import { AgentSprite } from '../../claudeville/src/presentation/character-mode/AgentSprite.js';
import {
    clearActionStripRefusal, demandActionStrip,
} from '../../claudeville/src/presentation/character-mode/AgentMotionController.js';
import { SPEED_RUNGS } from '../../claudeville/src/presentation/character-mode/MotionClock.js';
import { SpriteSheet } from '../../claudeville/src/presentation/character-mode/SpriteSheet.js';

const CELL = 92;
const TOP = SPEED_RUNGS[SPEED_RUNGS.length - 1];
const nextTask = () => new Promise(resolve => setTimeout(resolve, 0));

// Canvases that count their pixel work. Every read returns one solid block.
function installCanvas(t) {
    const created = [];
    const previous = globalThis.document;
    globalThis.document = {
        createElement() {
            const canvas = { width: 0, height: 0, reads: 0 };
            const ctx = {
                canvas, fillRect() {}, drawImage() {},
                getImageData(x, y, width, height) {
                    canvas.reads++;
                    const data = new Uint8ClampedArray(width * height * 4);
                    for (let row = 20; row < 80; row++) data.fill(200, (row * width + 30) * 4, (row * width + 60) * 4);
                    return { data, width, height };
                },
            };
            canvas.getContext = () => ctx;
            created.push(canvas);
            return canvas;
        },
    };
    AgentSprite.releaseSharedCaches();
    t.after(async () => {
        AgentSprite.releaseSharedCaches();
        await nextTask();
        globalThis.document = previous;
    });
    return created;
}

function sheet() {
    return { width: CELL * 8, height: CELL * 10, getContext() {} };
}

function body(id, source, rest = {}) {
    return Object.assign(Object.create(AgentSprite.prototype), {
        agent: { id, status: AgentStatus.RATE_LIMITED },
        assets: {},
        spriteCanvas: source,
        spriteSheet: new SpriteSheet(source),
        _spriteProfileKey: 'profile',
        _resourceOwnerKey: id,
        _cellBoundsCache: new Map(),
        ...rest,
    });
}

const cellAt = (column, row = 0) => ({ sx: column * CELL, sy: row * CELL, sw: CELL, sh: CELL });

test('a rate-limited crowd of one model shares one frost cell and one texture key', t => {
    installCanvas(t);
    const source = sheet();
    const first = body('a', source)._getFrozenTintCell(cellAt(0));
    for (let i = 0; i < 300; i++) {
        assert.equal(body(`crowd-${i}`, source)._getFrozenTintCell(cellAt(0)), first);
    }
    assert.equal(AgentSprite.sharedCacheStats().weatherCells, 1);
    assert.equal(AgentSprite.sharedCacheStats().privateDerivedEstimateBytes, CELL * CELL * 4);
    assert.notEqual(body('other', sheet())._getFrozenTintCell(cellAt(0)), first, 'another sheet has its own cell');
});

test('palette variants share the frost silhouette but not the painted snow course or a gear cut-out', t => {
    installCanvas(t);
    const dressed = { ...sheet(), __cvDressedKey: 'sheet|cell|hat' };
    const variant = (key) => body(key, sheet(), {
        _spriteProfileKey: key,
        _layerProfile: { identity: { modelClass: 'codex' }, palette: { key } },
        _drawCodexEquipment() {},
    });
    const [red, blue] = [variant('red'), variant('blue')];
    assert.equal(red._getFrozenTintCell(cellAt(0), dressed), blue._getFrozenTintCell(cellAt(0), dressed));
    assert.notEqual(red._snowCapCell(cellAt(0), dressed), blue._snowCapCell(cellAt(0), dressed));
    const gear = { identity: {}, frameGeometry: {} };
    assert.notEqual(red._getFrozenTintCell(cellAt(0), dressed, gear), blue._getFrozenTintCell(cellAt(0), dressed, gear));
});

test('the shared frost and snow LRU stays inside its byte budget and releases what it evicts', async t => {
    installCanvas(t);
    const sprite = body('storm', sheet());
    const limit = AgentSprite.sharedCacheStats().weatherCellByteLimit;
    assert.ok(limit >= 8 * 1024 * 1024 && limit <= 16 * 1024 * 1024);
    const hot = sprite._getFrozenTintCell(cellAt(0, 0));
    const cold = sprite._getFrozenTintCell(cellAt(1, 0));
    const fits = Math.floor(limit / (CELL * CELL * 4));
    let last = null;
    for (let i = 2; i <= fits; i++) {
        last = sprite._getFrozenTintCell(cellAt(i % 8, Math.floor(i / 8)));
        assert.equal(sprite._getFrozenTintCell(cellAt(0, 0)), hot, 'the hot cell stays resident');
        assert.ok(AgentSprite.sharedCacheStats().privateDerivedEstimateBytes <= limit);
    }
    assert.equal(cold.width, CELL, 'a record of this frame may still sample the evicted cell');
    await nextTask();
    assert.equal(cold.width, 0, 'then its backing store is released');
    assert.deepEqual([hot.width, last.width], [CELL, CELL]);
    const rebuilt = sprite._getFrozenTintCell(cellAt(1, 0));
    assert.notEqual(rebuilt, cold);
    assert.equal(rebuilt.__cvFrostKey, cold.__cvFrostKey);
    assert.ok(sprite._snowCapCell(cellAt(0, 0)).width > 0, 'the snow course shares the budget');

    AgentSprite.releaseSharedCaches();
    assert.equal(AgentSprite.sharedCacheStats().privateDerivedEstimateBytes, 0);
    assert.equal(AgentSprite.sharedCacheStats().weatherCells, 0);
    await nextTask();
    assert.equal(rebuilt.width, 0);
});

test('one body leaving releases its references, never the cells the others show', async t => {
    installCanvas(t);
    const source = sheet();
    const make = id => {
        const sprite = body(id, source, { _releaseProfileOwnership() {}, _frostTintState: { source } });
        sprite._gpuFrameRecord = { id: `agent:${id}`, alpha: 1, material: 'cloth', poseKey: 'sit' };
        sprite._frostTint = { cell: cellAt(0), dx: 1, dy: 2, source: null };
        return sprite;
    };
    const [leaving, staying] = [make('leaving'), make('staying')];
    const record = leaving._frostTintRecord();
    assert.equal(leaving._frostTintRecord(), record, 'a held pose reuses its record');
    assert.equal(record.id, 'agent:leaving:frost-tint');
    assert.equal(staying._frostTintRecord().source, record.source);
    assert.equal(staying._frostTintRecord().textureKey, record.textureKey);

    leaving.agent.status = AgentStatus.WORKING;
    assert.equal(leaving._frostTintRecord(), null);
    assert.deepEqual([leaving._frostGpuRecord, leaving._frostTint, leaving._frostTintState.source], [null, null, null]);
    leaving.releaseRenderResources();
    await nextTask();
    assert.equal(staying._frostTintRecord().source.width, CELL);
});

test('the foot anchor is measured once per sheet and facing, then shared', t => {
    const created = installCanvas(t);
    const source = sheet();
    const a = body('a', source);
    const anchor = a._stableFootAnchor(2);
    assert.deepEqual(anchor, { cx2: 30 + 59, maxY: 79 });
    const reads = created.reduce((sum, canvas) => sum + canvas.reads, 0);
    for (let i = 0; i < 100; i++) assert.equal(a._stableFootAnchor(2), anchor);
    assert.equal(body('b', source)._stableFootAnchor(2), anchor);
    assert.equal(created.reduce((sum, canvas) => sum + canvas.reads, 0), reads);
    assert.notEqual(a._stableFootAnchor(3), anchor, 'each facing has its own');
    assert.equal(body('c', null, { spriteSheet: null })._stableFootAnchor(0), a._stableFootAnchor.call({ spriteCanvas: null }, 0));
});

// --- Action strip demand ---

function stripAssets() {
    const assets = {
        strip: null, demands: 0, peeks: 0, _loadGeneration: 1,
        getActionStrip(id, { request = true } = {}) {
            if (request) assets.demands++;
            else assets.peeks++;
            return assets.strip;
        },
    };
    return assets;
}

const RUN_STRIP = { image: {}, meta: { cell: CELL, groups: { run: { rows: [21, 26], hold: 21 } } } };

function walker(assets, rest = {}) {
    return Object.assign(Object.create(AgentSprite.prototype), {
        agent: { id: 'a1', status: AgentStatus.WORKING },
        assets, _spriteIdentity: { spriteId: 'agent.x' }, _crowd: { place: null }, chatPartner: null,
        _gaitSpeed: TOP, motionScale: 1, moving: true, ...rest,
    });
}

test('a refused strip is demanded once per cooldown by a whole crowd, and shows the frame it lands', t => {
    let now = 1000;
    t.mock.method(performance, 'now', () => now);
    const assets = stripAssets();
    const crowd = Array.from({ length: 50 }, () => walker(assets));
    const frame = () => crowd.map(sprite => sprite._runGaitDue());
    for (let i = 0; i < 60; i++, now += 16) assert.ok(!frame().includes(true));
    assert.equal(assets.demands, 1, '3,000 asks inside one second make one demand');
    now += 1500;
    frame();
    assert.equal(assets.demands, 2, 'and one more once the cooldown ends');

    assets.strip = RUN_STRIP;
    now += 16;
    assert.ok(!frame().includes(false), 'a strip that lands mid-cooldown is used at once');
    const { peeks } = assets;
    frame();
    assert.equal(assets.peeks, peeks, 'a resident strip needs no peek');
});

test('models cool down on their own; a clear or a new load generation demands at once', t => {
    t.mock.method(performance, 'now', () => 5000);
    const assets = stripAssets();
    demandActionStrip(assets, 'agent.x');
    demandActionStrip(assets, 'agent.x');
    assert.equal(assets.demands, 1);
    demandActionStrip(assets, 'agent.y');
    assert.equal(assets.demands, 2);
    clearActionStripRefusal(assets, 'agent.x');
    demandActionStrip(assets, 'agent.x');
    assert.equal(assets.demands, 3);
    assets._loadGeneration++;
    demandActionStrip(assets, 'agent.x');
    assert.equal(assets.demands, 4);
    assert.equal(demandActionStrip(null, 'agent.x'), null);
    assert.equal(demandActionStrip(assets, undefined), null);
});

test('selecting or alerting a body clears its model refusal once its pin outranks', t => {
    t.mock.method(performance, 'now', () => 9000);
    const assets = Object.assign(stripAssets(), { retainProfileAssets() {}, releaseProfileAssets() {} });
    const sprite = walker(assets, { _resourceOwnerKey: 'pin-owner', _ownedProfileKey: '', selected: false });
    t.after(() => sprite._releaseProfileOwnership());
    const ask = () => demandActionStrip(assets, 'agent.x');
    sprite._syncProfileOwnership('pin-profile', ['agent.x']);
    ask();
    sprite._syncProfileOwnership('pin-profile', []);
    ask();
    assert.equal(assets.demands, 1);
    sprite.selected = true;
    sprite._syncProfileOwnership('pin-profile', []);
    ask();
    ask();
    assert.equal(assets.demands, 2, 'selection asks again at once, then cools down');
    sprite.selected = false;
    sprite._syncProfileOwnership('pin-profile', []);
    ask();
    assert.equal(assets.demands, 2, 'deselection does not');
    sprite.agent.status = AgentStatus.WAITING_ON_USER;
    sprite._syncProfileOwnership('pin-profile', []);
    ask();
    assert.equal(assets.demands, 3, 'an alert does');
});

test('a body that would walk anyway never probes for a run strip', () => {
    const assets = stripAssets();
    assets.strip = RUN_STRIP;
    const walks = [
        { _gaitSpeed: SPEED_RUNGS[0] },
        { agent: { id: 'a', status: AgentStatus.IDLE } },
        { _crowd: { place: { role: 'errand' } } },
        { agent: { id: 'a', status: AgentStatus.WORKING, isDeparted: true } },
    ];
    for (const rest of walks) assert.equal(walker(assets, rest)._runGaitDue(), false);
    assert.equal(assets.demands + assets.peeks, 0);
    assert.equal(walker(assets)._runGaitDue(), true);
    assert.equal(walker(assets, { agent: { id: 'a', status: AgentStatus.IDLE }, chatPartner: {} })._runGaitDue(), true);
    assert.equal(assets.demands, 2);
});
