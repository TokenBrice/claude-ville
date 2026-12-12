import test from 'node:test';
import assert from 'node:assert/strict';
import { AgentSprite } from '../../claudeville/src/presentation/character-mode/AgentSprite.js';
import { tileToWorld } from '../../claudeville/src/presentation/character-mode/Projection.js';
import { REST_SEATS } from '../../claudeville/src/config/townPlan.js';
import { BUILDING_DEFS } from '../../claudeville/src/config/buildings.js';
import { seatLineOffset } from '../../claudeville/src/presentation/character-mode/RestSeats.js';
import { getActiveMarkGovernor, setActiveMarkGovernor } from '../../claudeville/src/presentation/character-mode/MarkGovernor.js';

function recorder() {
    const draws = [], fills = [];
    return {
        draws, fills, globalAlpha: 1,
        save() {}, restore() {}, scale() {}, translate() {},
        drawImage(...args) { draws.push(args); },
        fillRect(...args) {
            assert.ok(this.fillStyle);
            assert.ok(args.every(Number.isInteger));
            fills.push([this.fillStyle, ...args]);
        },
    };
}

const meta = {
    cell: 92, grip: { sheathe: true },
    groups: {
        strike: { rows: [0, 5], hold: 5, contactFrame: 3, contact: { e: [58, 48], w: [34, 48] } },
        read: { rows: [6, 9], hold: 9 },
        wait: { rows: [10, 12], hold: 12 },
        sit: { rows: [13, 14], hold: 14, seatLine: { se: 65, sw: 66 } },
    },
};

function village(t, buildingType, currentTool) {
    const prior = globalThis.document;
    globalThis.document = { createElement: () => ({ getContext: recorder }) };
    const previous = getActiveMarkGovernor();
    setActiveMarkGovernor(null);
    const sheet = { width: 736, height: 920 };
    const strip = { image: { width: 736, height: 1380 }, meta };
    const assets = { getActionStrip: () => strip };
    const tile = BUILDING_DEFS.find(b => b.type === buildingType).visitTiles[0];
    const sprite = new AgentSprite({
        id: 'craft', status: 'working', currentTool, signalCertainty: 'observed', signalObservedAt: 100,
        provider: 'claude', model: 'claude-sonnet-4-5',
    }, {
        assets, deferInitialTarget: true, getBridgeLift: () => 24,
        compositor: { spriteFor: () => sheet, stripFor: () => strip.image },
    });
    t.after(() => {
        sprite.releaseRenderResources();
        setActiveMarkGovernor(previous);
        if (prior) globalThis.document = prior;
        else delete globalThis.document;
    });
    Object.assign(sprite, tileToWorld(tile), {
        _lastBuildingType: buildingType, _lastTargetTile: tile,
        _lastVisitMeta: { buildingType, queueGroup: tile.queueGroup },
        animState: 'idle', moving: false, direction: 2, motionScale: 1,
        _prepareSpriteCanvas: c => c,
        _getCellContentBounds: () => ({ minX: 20, minY: 16, maxX: 70, maxY: 78 }),
        _stableFootAnchor: () => ({ cx2: 92, maxY: 78 }),
        _stableContentWidth: () => 48,
        _layoutGroundMarks() {}, _drawNameTag() {}, _drawToolGlyphBadge() { return true; },
        _drawPatinaAndWeatherBody() {}, _drawSignatureMark() {}, _drawObservationSeal() {},
        _drawTurnSand() {}, _layoutClaudeHaloMark() {},
    });
    let now = 0;
    t.mock.method(Date, 'now', () => now);
    function draw(gpu, clock, renderMode = 'full') {
        now = clock;
        const ctx = recorder();
        sprite.setGpuWorldEnabled(gpu);
        const baseY = sprite.y;
        sprite.draw(ctx, 2, renderMode);
        assert.equal(sprite.y, baseY);
        const records = gpu ? sprite.getGpuWorldRecords() : [];
        if (gpu) sprite.drawGpuWorldOverlay(ctx, 2);
        const props = gpu ? records.filter(r => r.id.startsWith('guild-')).map(r => [r.source, r.x, r.y])
            : ctx.draws.filter(([image]) => image.__cvGroundKey?.startsWith('guild:'));
        return { ...ctx, records, props, cell: { ...sprite.currentPoseCell() } };
    }
    return { sprite, draw };
}

test('a reader works at one grounded trestle through the seeded page turn on both renderers', t => {
    const { sprite, draw } = village(t, 'archive', 'Read');
    sprite._toolRitual = { pose: 'page', phase: 'playing', stripGroup: 'gaze', beatOrigin: 1 };
    const frames = new Set();
    const first = draw(false, 0);
    assert.equal(first.props.length, 1);
    const [[desk, , top]] = first.props;
    assert.match(desk.__cvGroundKey, /^guild:desk:/);
    assert.equal(top + desk.height - 1, sprite.y - 24);
    for (let ms = 0; ms < 5000; ms += 200) {
        const frame = draw(ms % 400 === 0, ms);
        frames.add(frame.cell.sy / 92);
        assert.equal(frame.cell.group, 'read');
        assert.deepEqual(frame.props, first.props);
        assert.deepEqual(frame.fills, [], 'the authored book owns every page');
    }
    assert.deepEqual([...frames].sort(), [6, 7, 8, 9]);
    sprite.motionScale = 0;
    assert.equal(draw(true, 350).cell.sy, 9 * 92);
    assert.equal(draw(false, 700).cell.sy, 9 * 92);
    sprite._lastVisitMeta.queueOverflow = true;
    assert.deepEqual(draw(true, 900).props, []);
    sprite._lastVisitMeta.queueOverflow = false;
    sprite.y += 2;
    assert.deepEqual(draw(false, 900).props, [], 'still short of the desk');
});

test('the smith lifts the billet between bursts and never adds a strike to an inspection', t => {
    const { sprite, draw } = village(t, 'forge', 'Edit');
    const seen = new Set();
    let previous;
    for (let ms = 0; ms < 5500; ms += 50) {
        const frame = draw(false, ms);
        assert.deepEqual(draw(true, ms).props, frame.props);
        const [[block, , y], [tool]] = frame.props;
        assert.equal(y + block.height - 1, sprite.y - 24);
        const kind = tool.__cvGroundKey.split(':')[1];
        seen.add(kind);
        if (kind === 'inspect' && previous?.kind === 'hammer') assert.equal(previous.row, 5);
        if (kind === 'hammer' && previous?.kind === 'inspect') assert.equal(frame.cell.sy, 0);
        previous = { kind, row: frame.cell.sy / 92 };
        if (kind === 'inspect') {
            assert.equal(frame.cell.sy, 4 * 92);
            assert.match(block.__cvGroundKey, /:bare:/);
            assert.deepEqual(frame.fills, []);
        } else assert.match(block.__cvGroundKey, /:anvil:/);
    }
    assert.deepEqual([...seen].sort(), ['hammer', 'inspect']);
    sprite.motionScale = 0;
    assert.deepEqual(draw(true, 4200).props, draw(false, 0).props);
    assert.equal(draw(true, 400).cell.sy, 5 * 92);
    sprite.motionScale = 1;
    assert.deepEqual(draw(true, 450, 'compact').props, []);
    sprite.agent.currentTool = 'Grep';
    assert.deepEqual(draw(true, 450).props, []);
    sprite.agent.currentTool = 'Edit';
    sprite.observation.state = 'stale';
    assert.deepEqual(draw(false, 450).props, []);
    sprite.observation.state = 'fresh';
    sprite.agent.turnState = 'awaiting_input';
    sprite.agent.backgroundPending = { count: 1 };
    assert.deepEqual(draw(true, 450).props, []);
});

test('the admitted strike touches the billet once at either facing, even if the flash is shed', t => {
    const { sprite, draw } = village(t, 'forge', 'Write');
    sprite._toolRitual = { pose: 'hammer', phase: 'playing', stripGroup: 'strike', beatOrigin: 1 };
    const admitted = [];
    setActiveMarkGovernor({ admit(tier, x, y) {
        admitted.push([x, y]);
        return { draw: false, alpha: 0 };
    } });
    for (const direction of [2, 6]) {
        sprite.direction = direction;
        for (const gpu of [false, true]) {
            admitted.length = 0;
            const frame = draw(gpu, 460);
            assert.equal(frame.cell.sy, 3 * 92);
            const [[, left, top], [hammer, hx, hy]] = frame.props;
            assert.match(hammer.__cvGroundKey, /:hammer:.*:3$/);
            assert.deepEqual(admitted, [[left + (direction === 2 ? 10 : 12), top]]);
            assert.equal(hy + 15, top);
            assert.equal(hx + (direction === 2 ? 12 : 8), admitted[0][0]);
            assert.deepEqual(frame.fills, []);
        }
    }
});

test('only a fresh observed user request presents paper, with no seal carried into a new wait', t => {
    const { sprite, draw } = village(t, 'command', null);
    Object.assign(sprite.agent, { status: 'waiting_on_user', waitReason: 'approval' });
    sprite.motionScale = 0;
    const pending = draw(false, 0).fills;
    assert.ok(pending.length);
    assert.deepEqual(draw(true, 1000).fills, pending);
    sprite.agent.status = 'idle';
    const sealed = draw(true, 1100).fills;
    assert.ok(sealed.length);
    assert.notDeepEqual(sealed, pending);
    sprite.agent.status = 'waiting_on_user';
    assert.deepEqual(draw(false, 1150).fills, pending);
    sprite.agent.waitReason = 'plan_review';
    const plan = draw(false, 1200).fills;
    assert.ok(plan.length);
    assert.notDeepEqual(plan, pending);
    sprite.agent.waitReason = 'question';
    const question = draw(true, 1250).fills;
    assert.ok(question.length);
    assert.notDeepEqual(question, plan);
    for (const reason of [null, 'unknown', 'sealed']) {
        sprite.agent.waitReason = reason;
        assert.deepEqual(draw(false, 1300).fills, []);
    }
    sprite.agent.waitReason = 'approval';
    sprite.agent.signalCertainty = 'inferred';
    assert.deepEqual(draw(true, 1350).fills, []);
    sprite.agent.signalCertainty = 'observed';
    sprite.observation.state = 'stale';
    assert.deepEqual(draw(true, 1400).fills, []);
    sprite.observation.state = 'fresh';
    sprite.agent.status = 'waiting';
    assert.ok(!draw(false, 1450).fills.some(([tone]) => tone === pending[0][0]), 'ordinary waiting keeps its own cues');
});

test('on elevated Command steps only the actual sitter gets a backrest with the boots over the edge', t => {
    const { sprite, draw } = village(t, 'command', null);
    const seat = REST_SEATS.find(s => s.occluder === 'step' && s.facing === 'south-east');
    sprite.agent.status = 'idle';
    Object.assign(sprite, tileToWorld(seat), { _restSeat: seat, visitRole: 'rest', direction: 1 });
    const canvas = draw(false, 10);
    const gpu = draw(true, 10);
    assert.equal(canvas.cell.group, 'sit');
    assert.equal(canvas.cell.sh, 92);
    assert.equal(canvas.cell.dy + 65, sprite.y - 24 + seatLineOffset(seat));
    const [back, body] = gpu.records;
    assert.match(back.textureKey, /\|whole$/);
    assert.equal(back.source, canvas.draws[0][0]);
    assert.equal(body.sh, 92);
    assert.equal(body.y, canvas.cell.dy);
    assert.equal(gpu.records.length, 2);
    sprite.x += 3;
    assert.equal(draw(true, 20).records.length, 1);
});
