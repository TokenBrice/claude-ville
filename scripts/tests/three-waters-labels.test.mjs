import test from 'node:test';
import assert from 'node:assert/strict';
import { WORLD_BODY_FONT_11, WORLD_DISPLAY_FONT_8 } from '../../claudeville/src/config/theme.js';
import { publishReservedBox } from '../../claudeville/src/presentation/shared/ReservedRects.js';
import { AgentSprite } from '../../claudeville/src/presentation/character-mode/AgentSprite.js';
import { drawLabels } from '../../claudeville/src/presentation/character-mode/BuildingLabels.js';
import { measurePlaque, paintPlaque } from '../../claudeville/src/presentation/character-mode/BuildingPlaques.js';
import { overlaySlotPlanner } from '../../claudeville/src/presentation/character-mode/OverlaySlotPlanner.js';
import { withPostcardFrame } from '../../claudeville/src/presentation/character-mode/Postcard.js';
import { createThoughtColumn, layoutThoughtColumn, thoughtFittedText, THOUGHT_COMPACT_MAX_TEXT, THOUGHT_HEAD }
    from '../../claudeville/src/presentation/character-mode/ThoughtColumn.js';
import { fitLabelText, identityLabelWidth } from '../../claudeville/src/presentation/character-mode/WorldLabelKit.js';

function context() {
    return {
        font: 'initial', ink: [], save() {}, restore() {}, translate() {}, scale() {}, fillRect() {},
        getTransform: () => ({ a: 1, d: 1, e: 0, f: 0 }),
        fillText(text, x, y) { this.ink.push({ text, x, y, font: this.font }); },
        measureText(text) {
            const cell = this.font === WORLD_DISPLAY_FONT_8 ? 8 : 7;
            return { width: [...text].reduce((w, glyph) => w + (glyph === '水' ? 13.2 : cell), 0) };
        },
    };
}

function worker(id, x, y, status = 'working') {
    return { agent: { id, name: id, status }, x, y, gpuWorldEnabled: true };
}

function renderer(sprites, zoom = 2) {
    return {
        ...overlaySlotPlanner, overlayCtx: context(), camera: {
            zoom, worldToScreen: (x, y) => ({ x: x * zoom, y: y * zoom }),
            screenToWorld: (x, y) => ({ x: x / zoom, y: y / zoom }),
        },
        agentSprites: new Map(sprites.map(sp => [sp.agent.id, sp])),
        _screenViewport: () => ({ width: 1600, height: 800 }),
        _agentVisibleOnScreen: () => true, _reconcileChronicleBanners: () => null,
        markGovernor: { reserve() {} }, getReadMode: () => false, getSpeechDisplay: () => 'bubbles',
        _overlayNameRects: [], _overlayRegionCounts: new Map(), _overlayNameGrid: overlaySlotPlanner._createRectGrid(),
        _overlayPrioritizedSprites: [], _overlayBubbleSprites: [], _attentionWorldRects: [], _agentLabelHitRects: [],
    };
}

test('a fitted identity uses actual glyph widths, respects grapheme boundaries and leaves the canvas font alone', () => {
    const ctx = context();
    assert.equal(identityLabelWidth('水水水', { plate: true, ctx }), 40 + 13);
    assert.equal(ctx.font, 'initial');
    assert.equal(fitLabelText(ctx, 'A👩‍💻BC', 21), 'A…');
    assert.equal(fitLabelText(ctx, 'A👩‍💻BC', 35), 'A👩‍💻…');
    assert.equal(fitLabelText(ctx, 'A👩‍💻BC', 6), '');
});

test('selected plate clears a live bell on its first frame and paints exactly where reserved at fractional zoom', () => {
    const zoom = 1.25;
    const selected = {
        ...worker('水水水', 200, 210), selected: true, _zoom: zoom,
        _visualAnchorY: () => 200, identityLabelTopPx: () => 10,
        _bodyBox: { left: -12, right: 12, top: -48, bottom: 0 },
    };
    const waiting = worker('question', 200, 290, 'waiting_on_user');
    const sprites = [waiting, selected];
    const r = renderer(sprites, zoom);
    r._assignAgentOverlaySlots(sprites, zoom);
    const [bell] = r._attentionLayout.beacons;
    assert.equal(bell.bottom, Math.round((waiting.y - 64) * zoom) - 2);
    assert.equal(waiting.overlaySlot, null);
    const [rect] = r._collectAgentLabelHitRects(sprites);
    assert.ok(!r._attentionWorldRects.some(other => r._rectsOverlap(rect, other)));
    assert.ok(selected.labelShiftY || selected.labelShiftX);
    let stamp;
    selected._drawOverlayStamp = (_ctx, _key, x, y, w, h) => { stamp = { x, y, w, h }; };
    AgentSprite.prototype._drawNamePlate.call(selected, r.overlayCtx);
    assert.deepEqual(stamp, {
        x: Math.round((rect.x - selected.x) * zoom) + 2,
        y: Math.round((rect.y - selected._visualAnchorY()) * zoom) + 2,
        w: Math.round(rect.w * zoom) - 4, h: Math.round(rect.h * zoom) - 4,
    });
});

test('the spatial grid keeps a selected plate inside the frame and off the dock as a crowd reverses', t => {
    const dock = { left: 1320, right: 1600, top: 717, bottom: 800 };
    publishReservedBox('label-test-dock', dock);
    t.after(() => publishReservedBox('label-test-dock', null));
    const selected = {
        ...worker('X', 795, 396), selected: true, _bodyBox: { left: -20, right: 20, top: -65, bottom: 0 },
    };
    const roster = [selected, ...Array.from({ length: 99 }, (_, i) =>
        worker('agent' + i, 50 + i % 11 * 50, 110 + Math.floor(i / 11) * 25, i < 4 ? 'waiting_on_user' : 'working'))];
    const r = renderer(roster);
    const assign = () => {
        r._assignAgentOverlaySlots(roster, 2, { agentRenderMode: 'minimal' });
        assert.equal(r._attentionLayout.beacons.length, 4);
        assert.equal(r._attentionLayout.plates.flatMap(p => p.ids).length, 4);
        assert.equal(selected.labelPlate, true);
        const rect = r._agentIdentityRect(selected, selected.overlaySlot);
        assert.ok(rect.x >= 0 && rect.x + rect.w <= 800 && rect.y >= 0 && rect.y + rect.h <= 400);
        assert.ok(!r._rectsOverlap(rect, r._screenRectToWorld(dock)));
        assert.ok(!r._rectsOverlap(rect, { x: 775, y: 331, w: 40, h: 65 }));
        return rect;
    };
    const first = assign();
    roster.reverse();
    assert.deepEqual(assign(), first);
});

test('equal-priority names keep their seats across painter order changes and a dense rest tier yields to READ', () => {
    const sprites = ['d', 'c', 'a', 'b'].map((id, index) => worker(id, 10 + index * 20, 200));
    const r = renderer(sprites);
    const admitted = () => {
        r._assignAgentOverlaySlots(sprites, 2, { agentRenderMode: 'compact' });
        return sprites.filter(sp => sp.overlaySlot != null).map(sp => sp.agent.id).sort();
    };
    assert.deepEqual(admitted(), ['a', 'b']);
    sprites.reverse();
    assert.deepEqual(admitted(), ['a', 'b']);
    r.getReadMode = () => true;
    assert.deepEqual(admitted(), ['a', 'b', 'c', 'd']);
});

test('dense speech gives a long wait first claim and restores full rows for READ', () => {
    const sprites = Array.from({ length: 5 }, (_, i) => ({
        ...worker('s' + i, 80 + 140 * i, 230),
        _activitySnapshot: { text: 'Reading' }, _dialogueDisplayUntil: 100 + i,
        _activityThread: () => [{ text: 'Comparing the latest changes in the inspector' }],
        _headTopY: () => 150,
    }));
    const waiting = { ...worker('waiting', 740, 230, 'waiting'), _shouldUseLongWaitClock: () => true, _headTopY: () => 150 };
    const roster = [...sprites, waiting];
    const r = renderer(roster);
    const assign = () => r._assignAgentOverlaySlots(roster, 2, { agentRenderMode: 'minimal' });
    assign();
    assert.equal(roster.filter(sp => sp.bubbleSlot != null).length, 3);
    assert.equal(waiting._thoughtColumn.clock, true);
    assert.notEqual(waiting.bubbleSlot, null);
    assert.ok(sprites.every(sp => sp._thoughtHeadMaxText === THOUGHT_COMPACT_MAX_TEXT));
    r.getReadMode = () => true;
    assign();
    assert.equal(roster.filter(sp => sp.bubbleSlot != null).length, 6);
    assert.ok(sprites.every(sp => sp._thoughtHeadMaxText === THOUGHT_HEAD.maxText));
});

test('a shortened low-confidence tool description still reserves and prints the question mark', () => {
    const text = 'Inspecting the most recent code changes in the village';
    const column = layoutThoughtColumn(createThoughtColumn(), [{ text, confidence: 0.4 }], false, false, 0, 1, 0, 98);
    const shown = thoughtFittedText(text, column.headKeep, '?');
    assert.match(shown, /…\?$/);
    assert.equal(column.textWidth, shown.length * 7);
    assert.ok(column.textWidth <= 98);
});

test('the resting plaque shares a baseline and right-aligns exact ledger tails even for very wide names', () => {
    const ctx = context();
    const attempt = {
        text: 'HARBOR', compact: true, maxTextWidth: 150, rowMaxWidth: 90,
        rows: [{ label: '水'.repeat(24), tail: '128' }, { label: 'A', tail: '3' }],
    };
    const plaque = measurePlaque(ctx, { type: 'harbor' }, attempt, { count: 47 });
    paintPlaque(ctx, plaque, { x: 0, y: 0, labelScale: 1 });
    const [title, count, first, tail, , last] = ctx.ink;
    assert.equal(title.font, WORLD_BODY_FONT_11);
    assert.equal(title.y, count.y);
    assert.equal(count.text, '47');
    assert.equal(tail.text, ' 128');
    assert.equal(last.text, ' 3');
    assert.ok(first.x + ctx.measureText(first.text).width <= tail.x);
    assert.equal(tail.x + ctx.measureText(tail.text).width, last.x + ctx.measureText(last.text).width);
});

test('even an explicit Glass or READ call cannot stamp building labels into a postcard', () => {
    withPostcardFrame(() => drawLabels.call({}, context(), { readMode: true, glassPass: true }));
});
