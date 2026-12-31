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

test('attention refreshes every frame, while names and live speech reuse settled slots for at most 100 ms', t => {
    let now = 500, text = 'Reading';
    t.mock.method(performance, 'now', () => now);
    const speaker = {
        ...worker('smith', 120, 220), _activitySnapshot: { text },
        _activityThread: () => [{ text }], _headTopY: () => 160,
    };
    const bell = worker('help', 450, 250, 'waiting_on_user');
    const roster = [speaker, bell];
    const host = renderer(roster);
    const solves = t.mock.method(host, '_assignAgentBubbleSlots');
    const names = t.mock.method(host, '_agentIdentityRect');
    const assign = () => {
        host._assignAgentOverlaySlots(roster, 2);
        return solves.mock.callCount();
    };
    assert.equal(assign(), 1);
    const first = host._attentionLayout;
    assert.equal(first.beacons.length, 1);
    assert.notEqual(speaker.bubbleSlot, null);
    const nameCount = names.mock.callCount();
    speaker._statusThread = null; // consumed by column paint
    now += 99;
    assert.equal(assign(), 1);
    assert.notEqual(host._attentionLayout, first);
    assert.equal(names.mock.callCount(), nameCount);
    assert.equal(speaker._statusThread[0].text, text);
    now++;
    assert.equal(assign(), 2);
    let count = 2;
    for (const change of [
        () => { host.camera.renderOffsetX = 1; },
        () => { text = 'Testing'; },
        () => { speaker.agent.name = 'A longer name'; },
        () => { speaker.x++; },
        () => { speaker._headTopY = () => 161; },
        () => { speaker.hovered = true; },
        () => { speaker.hovered = false; },
        () => { speaker.selected = true; },
        () => { speaker.selected = false; },
        () => { bell.x = speaker.x; bell.y = speaker.y + 76; },
        () => { speaker._activitySnapshot = null; },
        () => { roster.pop(); host.agentSprites.delete('help'); },
    ]) {
        change();
        assert.equal(assign(), ++count, String(change));
    }
    assert.equal(speaker.bubbleSlot, null);
    assert.equal(host._attentionLayout.beacons.length, 0);
    assert.equal(speaker.overlaySlot, 0);
});

// Counts what a frame builds per speaker: activity threads and label tops.
function talker(id, x, y, freshness, calls) {
    const thread = [{ text: `Reading ${id}` }];
    return {
        ...worker(id, x, y), _activitySnapshot: { text: thread[0].text }, _dialogueDisplayUntil: freshness,
        _activityThread() { calls.threads++; return thread; },
        _headTopY: () => y - 60,
        _labelTopY(top) { calls.tops++; return top; },
    };
}

test('a settled overview with one caption builds one thread per frame, whatever the crowd', t => {
    let now = 500;
    t.mock.method(performance, 'now', () => now);
    const calls = { threads: 0, tops: 0 };
    const roster = Array.from({ length: 24 }, (_, i) => talker(`s${i}`, 80 + 55 * i, 220, i, calls));
    const host = renderer(roster, 1);
    host.getSpeechDisplay = () => 'auto';
    for (const at of [500, 516, 599, 600, 616]) {
        now = at;
        calls.threads = calls.tops = 0;
        host._assignAgentOverlaySlots(roster, 1);
        assert.equal(host._speechDisplayPlan.drawBubbles, false);
        // The attention layout reads each speaker's head once; the caption adds one.
        assert.ok(calls.threads <= 1 && calls.tops <= roster.length + 1, `${at}: ${calls.threads} threads, ${calls.tops} label tops`);
        assert.equal(roster.filter(sp => sp.bubbleSlot != null).length, 1);
        assert.equal(roster[23].bubbleSlot, 0, 'the freshest line speaks');
        assert.equal(host._routineSlotMemo, null, 'no roster key is kept');
    }
});

test('a settled bubble frame builds threads only for the speakers in view, on a miss and on a hit', t => {
    let now = 500;
    t.mock.method(performance, 'now', () => now);
    const calls = { threads: 0, tops: 0 };
    // The view is 1600 x 800 at zoom 2: x past 800 stands outside it.
    const roster = Array.from({ length: 12 }, (_, i) => talker(`s${i}`, i < 4 ? 100 + 180 * i : 2000 + 100 * i, 220, i, calls));
    const host = renderer(roster);
    // Off-frame agents would raise an edge tally, which keeps the live solve.
    for (const sp of roster.slice(4)) host.agentSprites.delete(sp.agent.id);
    const solves = t.mock.method(host, '_assignAgentBubbleSlots');
    host._assignAgentOverlaySlots(roster, 2);
    assert.deepEqual([solves.mock.callCount(), calls.threads], [1, 4], 'the solve reuses the key\'s threads');
    const slots = roster.map(sp => sp.bubbleSlot);
    now += 16;
    calls.threads = 0;
    host._assignAgentOverlaySlots(roster, 2);
    assert.deepEqual([solves.mock.callCount(), calls.threads], [1, 4]);
    assert.deepEqual(roster.map(sp => sp.bubbleSlot), slots);
    roster[11].x = 750;
    host._assignAgentOverlaySlots(roster, 2);
    assert.equal(solves.mock.callCount(), 2, 'a speaker that enters the view');
});

test('a cached placement ends with the first 4 s seat hold, so a fresher speaker is seated on time', t => {
    let now = 500;
    t.mock.method(performance, 'now', () => now);
    const calls = { threads: 0, tops: 0 };
    const roster = Array.from({ length: 3 }, (_, i) => talker(`s${i}`, 100 + 200 * i, 220, 10 + i, calls));
    const host = renderer(roster);
    const solves = t.mock.method(host, '_assignAgentBubbleSlots');
    const assign = at => {
        now = at;
        host._assignAgentOverlaySlots(roster, 2, { agentRenderMode: 'minimal' });
        return solves.mock.callCount();
    };
    assign(500);
    assert.ok(roster.every(sp => sp._thoughtSeatedAt === 500), 'three seats, all held');
    const fresh = talker('fresh', 700, 220, 99, calls);
    roster.push(fresh);
    host.agentSprites.set('fresh', fresh);
    assign(600);
    assert.equal(fresh.bubbleSlot ?? null, null, 'the budget of three is held');
    const count = assign(4450);
    assert.equal(host._routineSlotMemo.until, 4500, 'not 4550');
    assert.equal(assign(4499), count);
    assert.equal(fresh.bubbleSlot ?? null, null);
    assert.equal(assign(4500), count + 1);
    assert.notEqual(fresh.bubbleSlot ?? null, null, 'seated on the boundary');
    assert.equal(roster.filter(sp => sp.bubbleSlot != null).length, 3);
});

test('an identity width measured on the overlay survives its tracking wrapper', () => {
    const sprite = { ...worker('unmeasured until now', 200, 200), identityLabelTopPx: () => 4 };
    const host = renderer([sprite]);
    const canvas = {};
    let measures = 0;
    const surface = () => ({ ...context(), canvas, measureText(text) { measures++; return { width: text.length * 7 }; } });
    host.overlayCtx = surface();
    const first = host._agentIdentityRect(sprite);
    assert.ok(measures > 0);
    const before = measures;
    host.overlayCtx = surface();
    assert.deepEqual(host._agentIdentityRect(sprite), first);
    assert.equal(measures, before, 'the same canvas');
    host.overlayCtx = { ...surface(), canvas: {} };
    host._agentIdentityRect(sprite);
    assert.ok(sprite._identityMeasure.surface !== canvas, 'another canvas measures again');
});
