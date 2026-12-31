import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import test from 'node:test';
import { BuildingSprite } from '../../claudeville/src/presentation/character-mode/BuildingSprite.js';
import { RecordingContext } from './support/world-frame.mjs';

function fixture(t) {
    let now = 20;
    t.mock.method(performance, 'now', () => now);
    const ctx = new RecordingContext();
    const camera = { renderOffsetX: 0, renderOffsetY: 0, zoom: 2 };
    const options = { camera, zoom: 2, dpr: 1, reserved: [], viewport: { width: 320, height: 200 }, worldAsh: false };
    const assets = { getDims: () => ({ w: 128, h: 112 }), getAnchor: () => [64, 100], getMask: () => null };
    const host = new BuildingSprite(assets, {}, null);
    host.buildings = [{ type: 'forge', label: 'Forge' }];
    host._buildingScreenCenter = () => ({ x: 100, y: 180 });
    host.agentSprites = [{ agent: { id: 'a', status: 'working' }, _lastBuildingType: 'forge' }];
    host._bracketTallyTypes = new Set();
    const measure = t.mock.method(host, '_labelRenderAttempts');
    const paint = t.mock.method(host, '_paintPlaque', () => {});
    const draw = (at = now) => {
        now = at;
        host.drawLabels(ctx, options);
        return measure.mock.callCount();
    };
    return { host, ctx, options, paint, draw };
}

test('still placements repaint and restore fresh hit boxes, Theatre and only the current bracket tally', t => {
    const { host, options, paint, draw } = fixture(t);
    options.theatreMode = true;
    options.selectedType = 'forge';
    host._bracketTallyTypes.add('harbor');
    assert.equal(draw(), 1);
    assert.deepEqual([...host.plaqueDrawnTypes], ['forge', 'harbor']);
    const expected = structuredClone(host.plaqueWorldRects);
    assert.equal(expected.length, 1);
    host.plaqueWorldRects[0].left = -999;
    host.plaqueDrawnTypes.clear();
    host._theatreMode = false;
    host._bracketTallyTypes.add('command');
    assert.equal(draw(119), 1);
    assert.deepEqual(host.plaqueWorldRects, expected);
    assert.deepEqual([...host.plaqueDrawnTypes], ['forge', 'command']);
    assert.equal(host._theatreMode, true);
    assert.equal(host._bracketTallyTypes.size, 0);
    assert.equal(paint.mock.callCount(), 2);
    assert.deepEqual(paint.mock.calls[1].arguments, paint.mock.calls[0].arguments);
    assert.equal(draw(120), 2, 'a hit must not extend the 100 ms deadline');
});

const boxAt = ({ left, right, top, bottom }) => ({ x: left, y: top, w: right - left, h: bottom - top });

test('camera, viewport, live signage, chrome and in-place mask changes invalidate immediately', t => {
    const { host, options, ctx, draw } = fixture(t);
    const ash = { mask: new Uint8Array(16).fill(1), w: 4, h: 4, left: 900, top: 900 };
    options.worldAsh = ash;
    let solves = draw();
    for (const change of [
        () => options.camera.renderOffsetX++,
        () => options.camera.renderOffsetY++,
        () => options.camera.zoom++,
        () => options.dpr++,
        () => options.viewport.height++,
        () => ctx.canvas.width++,
        () => { host.buildings[0].label = 'Smith'; },
        () => { host.buildings[0].badgeText = 'New'; },
        () => { host.hovered = host.buildings[0]; },
        () => { options.selectedType = 'forge'; },
        () => { options.readMode = true; },
        () => { host._readPlaques = new Map([['forge', ['EDIT · 1']]]); },
        () => { host._readPlaques.get('forge')[0] = 'EDIT · 2'; },
        () => { options.theatreMode = true; },
        () => host.agentSprites.push({ agent: { id: 'b', status: 'working' }, _lastBuildingType: 'forge' }),
        () => { host.agentSprites[0].agent.status = 'waiting_on_user'; },
        () => options.reserved.push({ left: 1, top: 1, right: 4, bottom: 4 }),
        () => options.reserved[0].left++,
        () => { options.harborPendingRepos = [{ project: '/r/a', count: 2, profile: { shortName: 'a' } }]; },
        () => { options.squads = [{ name: 'Lead', out: 1, returned: 0 }]; },
        () => { options.squads[0].returned = 1; },
        () => ash.left++,
        () => { host.buildings.push({ type: 'mine', label: 'Mine' }); },
    ]) {
        // Unrelated churn must not bypass the key under test.
        host._placementMisses = 0;
        assert.equal(draw(), solves, 'the scene is still');
        change();
        const before = solves;
        solves = draw();
        assert.ok(solves > before, String(change));
    }
    const mask = new Uint8Array(128 * 112);
    host.assets.getMask = () => mask;
    host._placementMisses = 0;
    assert.ok(draw() > solves, 'a mask that becomes resident');
});

test('both a new name and a separately supplied beacon evict an overlapping cached board, its margin and its post', t => {
    const { host, draw } = fixture(t);
    let now = 20;
    let solves = 0;
    for (const field of ['identityWorldRects', 'attentionWorldRects']) {
        host._placementMisses = 0;
        assert.equal(draw(now), ++solves);
        assert.equal(draw(), solves);
        const { left, right, top, bottom } = host.plaqueWorldRects[0];
        host[field] = [boxAt({ left, right, top, bottom })];
        assert.equal(draw(), ++solves);
        for (const r of host.plaqueWorldRects) {
            assert.ok(r.right <= left || r.left >= right || r.bottom <= top || r.top >= bottom);
        }
        // Once clear, the board goes home on the next refresh.
        host[field] = [];
        assert.equal(draw(now += 100), ++solves);
        assert.deepEqual(boxAt(host.plaqueWorldRects[0]), boxAt({ left, right, top, bottom }));
        // The solver keeps 2 screen px clear around a board (zoom 2).
        host[field] = [{ x: right + 0.5, y: top, w: 4, h: 4 }];
        assert.equal(draw(), ++solves, 'the margin');
        host[field] = [];
        host._placementMisses = 0;
        assert.equal(draw(now += 100), ++solves);
        const { options } = host._placementMemo.boards[0];
        assert.ok(options.poleBottom > bottom + 2);
        host[field] = [{ x: options.x, y: options.poleBottom - 0.5, w: 1, h: 4 }];
        assert.equal(draw(), ++solves, 'the post');
        host[field] = [];
        now += 100;
    }
});

test('bodies and names moving away from every board keep the cached placement', t => {
    const { host, options, draw } = fixture(t);
    const walker = { x: 900, y: 900, w: 30, h: 12 };
    host.identityWorldRects = options.occupiedBoxes = [walker];
    assert.equal(draw(), 1);
    for (let frame = 0; frame < 5; frame++) {
        walker.x += 3;
        walker.y -= 2;
        if (frame === 3) options.occupiedBoxes.push({ x: 700, y: 20, w: 8, h: 8 });
        assert.equal(draw(20 + frame * 16), 1, `frame ${frame}`);
    }
    // A soft box (the caption band) may lie under a board, but not shift there.
    const caption = { x: 600, y: 600, w: 4, h: 4 };
    options.occupiedBoxes = [walker, caption];
    assert.equal(draw(200), 2, 'the refresh');
    caption.x++;
    assert.equal(draw(201), 2, 'away from the board');
    const { left, top } = host.plaqueWorldRects[0];
    Object.assign(caption, { x: left + 1, y: top + 1 });
    assert.equal(draw(202), 3, 'under the board');
});

test('the key is written in place: no JSON, no matrix read, and no READ rows outside READ', t => {
    const { host, options, ctx, draw } = fixture(t);
    options.squads = [{ name: 'Lead', out: 1, returned: 0 }];
    host._readPlaques = { get() { throw new Error('READ rows are not an input at rest'); } };
    draw();
    host._placementMemo = null;
    draw();
    const keys = [...host._placementKeys];
    t.mock.method(JSON, 'stringify', () => { throw new Error('the key must not serialize'); });
    const matrix = t.mock.method(ctx, 'getTransform');
    const solves = draw();
    assert.equal(matrix.mock.callCount(), 0, 'a hit reads no transform');
    for (let i = 1; i < 6; i++) {
        host._placementMisses = 0;
        options.camera.renderOffsetX = i;
        assert.equal(draw(), solves + i);
        assert.equal(draw(), solves + i);
        assert.ok(keys.includes(host._placementMemo.key));
        assert.equal(host._placementKeys[0], keys[0]);
        assert.equal(host._placementKeys[1], keys[1]);
    }
});

test('steady churn backs off to the bare solve, then samples again and recovers', t => {
    const { host, options, draw } = fixture(t);
    const reads = t.mock.method(host.assets, 'getAnchor');
    let solves = draw();
    const costs = [];
    for (let frame = 0; frame < 70; frame++) {
        options.camera.renderOffsetX++;
        const before = reads.mock.callCount();
        assert.equal(draw(), ++solves, 'churn always solves');
        costs.push(reads.mock.callCount() - before);
    }
    const keyed = Math.max(...costs);
    const sampled = costs.flatMap((cost, frame) => (cost === keyed ? [frame] : []));
    // Four misses in a row, 30 bare frames, one frame to fill the memo and one to test it.
    assert.deepEqual(sampled, [0, 1, 2, 3, 34, 35, 66, 67]);
    host._placementCooldown = 1;
    assert.equal(draw(), ++solves, 'the last bare frame');
    assert.equal(host._placementMemo, null);
    assert.equal(draw(), ++solves);
    assert.equal(draw(), solves, 'a still scene hits again');
    assert.equal(host._placementMisses, 0);
});

test('a World Ash mask moved in place across a board relocates it at once', t => {
    const { host, options, draw } = fixture(t);
    options.zoom = options.camera.zoom = 1;
    host.assets.getMask = () => null;
    const ash = { mask: new Uint8Array(400 * 400).fill(1), w: 400, h: 400, left: 5000, top: 5000 };
    options.worldAsh = ash;
    assert.equal(draw(), 1);
    assert.equal(draw(), 1);
    const before = host.plaqueWorldRects[0];
    const masks = host._signForeignMasks(ash);
    assert.equal(host._signForeignMasks(ash), masks, 'still while the ash is');
    ash.left = Math.round(before.left) - 200;
    ash.top = Math.round(before.top) - 200;
    assert.equal(draw(), 2);
    assert.notEqual(host._signForeignMasks(ash), masks);
    for (const r of host.plaqueWorldRects) {
        assert.ok(r.right <= ash.left || r.left >= ash.left + ash.w || r.bottom <= ash.top || r.top >= ash.top + ash.h);
    }
    ash.left = 5000;
    assert.equal(draw(), 3);
    assert.deepEqual(host.plaqueWorldRects[0], before);
});

test('query and pre-boot rollback switches disable placement and dirty tracking independently', () => {
    execFileSync(process.execPath, ['--input-type=module', '-e', `
        import assert from 'node:assert/strict';
        globalThis.location = { search: '?labelMemo=0' };
        globalThis.__cvSceneOptions = { overlayDirty: false };
        const path = './claudeville/src/presentation/character-mode/';
        const { sceneOptions } = await import(path + 'gpu/GpuSceneOptions.js');
        assert.equal(sceneOptions.labelMemo, false);
        assert.equal(sceneOptions.overlayDirty, false);
        const { drawLabels } = await import(path + 'BuildingLabels.js');
        let solves = 0;
        const host = { buildings: [{ type: 'forge' }], assets: { getDims: () => null },
            _musterRows: () => [], _plaqueCountsByType: () => new Map(),
            _plaqueWorldViewport() {}, _reservedWorldBoxes: () => [], _signForeignMasks: () => [],
            _buildingScreenCenter() { solves++; } };
        drawLabels.call(host, {}, { worldAsh: false });
        drawLabels.call(host, {}, { worldAsh: false });
        assert.equal(solves, 2);
        assert.equal(host._placementMemo, null);
        globalThis.location.search = '?overlayDirty=0';
        globalThis.__cvSceneOptions = { labelMemo: false };
        const alternate = await import(path + 'gpu/GpuSceneOptions.js?alternate');
        assert.equal(alternate.sceneOptions.overlayDirty, false);
        assert.equal(alternate.sceneOptions.labelMemo, false);
    `]);
});
