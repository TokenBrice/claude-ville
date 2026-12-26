import test from 'node:test';
import assert from 'node:assert/strict';

import anchors from '../../claudeville/assets/sprites/characters/anchors.json' with { type: 'json' };
import { AgentStatus } from '../../claudeville/src/domain/value-objects/AgentStatus.js';
import { AgentGpuOverlayRenderer } from '../../claudeville/src/presentation/character-mode/AgentGpuOverlayRenderer.js';
import { AgentSprite } from '../../claudeville/src/presentation/character-mode/AgentSprite.js';
import { resolveHeadAccessory } from '../../claudeville/src/presentation/character-mode/Compositor.js';
import {
    NEON_PRISM_GAP,
    NEON_PRISM_ID_PREFIX,
    NEON_PRISM_ROWS,
    clearNeonPrismStampCache,
    neonEffortPrismStamp,
    neonEmissiveGate,
    neonPrismHoverLift,
} from '../../claudeville/src/presentation/character-mode/NeonEffortPrism.js';
import { getModelVisualIdentity } from '../../claudeville/src/presentation/shared/ModelVisualIdentity.js';

function stubCanvasDocument(t) {
    const hadDocument = 'document' in globalThis;
    const realDocument = globalThis.document;
    globalThis.document = {
        createElement() {
            const fills = [];
            return {
                width: 0,
                height: 0,
                fills,
                getContext() {
                    return {
                        fillStyle: '',
                        fillRect(x, y, w, h) {
                            fills.push({ x, y, w, h, fillStyle: this.fillStyle });
                        },
                    };
                },
            };
        },
    };
    clearNeonPrismStampCache();
    t.after(() => {
        clearNeonPrismStampCache();
        if (hadDocument) globalThis.document = realDocument;
        else delete globalThis.document;
    });
}

test('Neon suppresses the generic head effort crown while keeping effortTier and Dashboard crest', () => {
    for (const model of ['gemini-4-neon', 'gemini-pro-orchestrator-neon']) {
        for (const effort of ['low', 'medium', 'high', 'xhigh', 'max', 'ultra']) {
            const id = getModelVisualIdentity(model, effort, 'antigravity', 'agent-neon-1');
            assert.equal(id.modelClass, 'neon');
            assert.equal(id.effortTier, effort);
            assert.equal(id.allowRuntimeEffortAccessory, false, `${model} ${effort} suppresses generic head crown`);
            assert.equal(id.showDashboardEffortCrest, true, `${model} ${effort} keeps Dashboard effort crest`);
            assert.equal(
                resolveHeadAccessory({
                    effortAccessory: id.effortAccessory,
                    allowEffort: id.allowRuntimeEffortAccessory !== false,
                    agentId: 'agent-neon-1',
                    headCovered: true,
                }),
                null,
                `${model} ${effort} receives no generic head overlay`,
            );
        }
    }

    // Models without a bespoke effort visual retain the generic runtime effort accessory policy.
    const haikuXhigh = getModelVisualIdentity('claude-haiku-4-5', 'xhigh', 'claude', 'agent-haiku-1');
    assert.equal(haikuXhigh.allowRuntimeEffortAccessory, true);
    assert.equal(
        resolveHeadAccessory({
            effortAccessory: haikuXhigh.effortAccessory,
            allowEffort: haikuXhigh.allowRuntimeEffortAccessory !== false,
            agentId: 'agent-haiku-1',
            headCovered: true,
        }),
        'effortXhigh',
    );
});

test('Neon emissive gate scales monotonically with reasoning effort tier', () => {
    const low = neonEmissiveGate('low');
    const med = neonEmissiveGate('medium');
    const high = neonEmissiveGate('high');
    const xhigh = neonEmissiveGate('xhigh');
    const max = neonEmissiveGate('max');
    const ultra = neonEmissiveGate('ultra');
    assert.equal(neonEmissiveGate('none'), low);
    assert.equal(neonEmissiveGate(null), low);
    assert.ok(low > 0 && low < med && med < high && high < xhigh);
    assert.equal(xhigh, 1);
    assert.equal(max, 1);
    assert.equal(ultra, 1);
});

test('Neon floating prism stamps exist only for xhigh/max/ultra with non-emissive dark keylines', (t) => {
    stubCanvasDocument(t);
    for (const tier of [null, 'none', 'low', 'medium', 'high']) {
        assert.equal(neonEffortPrismStamp(tier), null, `${tier} has no floating prism`);
    }
    for (const tier of ['xhigh', 'max', 'ultra']) {
        const rows = NEON_PRISM_ROWS[tier];
        const stamp = neonEffortPrismStamp(tier);
        assert.ok(stamp, `${tier} produces a prism stamp`);
        assert.equal(stamp.width, rows[0].length);
        assert.equal(stamp.height, rows.length);
        assert.ok(stamp.__cvPrismKey.startsWith(`${NEON_PRISM_ID_PREFIX}${tier}:`));
        assert.ok(stamp.__cvEmissive, `${tier} carries an emissive companion`);
        assert.ok(stamp.fills.length > stamp.__cvEmissive.fills.length, 'dark outline pixels stay non-emissive');
        assert.equal(neonEffortPrismStamp(tier), stamp, 'stamp is cached per tier');
    }
});

test('Neon prism hover lift is static under reduced motion and bounded in [-1, 0]', () => {
    assert.equal(neonPrismHoverLift('neon-a', 500, false), 0);
    const seen = new Set();
    for (let t = 0; t < 2400; t += 100) {
        const lift = neonPrismHoverLift('neon-a', t, true);
        assert.ok(lift === 0 || lift === -1);
        seen.add(lift);
    }
    assert.deepEqual([...seen].sort((a, b) => a - b), [-1, 0]);
});

test('AgentGpuOverlayRenderer sets Neon emissiveGate by effort tier and zeroes it when departed', () => {
    const makeFrame = (agent, identity) => {
        const host = {
            gpuWorldEnabled: true,
            spriteCanvas: { width: 736, height: 920 },
            spriteSheet: { cellSize: 92 },
            agent,
            _spriteIdentity: identity,
            animState: 'idle',
            direction: 0,
            motionScale: 0,
            selected: false,
            hovered: false,
            assets: {},
        };
        const overlay = new AgentGpuOverlayRenderer(host);
        overlay.setFrameRecord({
            cell: { sx: 0, sy: 552, sw: 92, sh: 92 },
            dx: 10,
            dy: 20,
            drawScale: 1,
            profileKey: 'p',
            spriteId: identity.spriteId,
            identity,
        });
        return host._gpuFrameRecord;
    };

    const neonLow = getModelVisualIdentity('gemini-4-neon', 'low', 'antigravity', 'a');
    const neonHigh = getModelVisualIdentity('gemini-4-neon', 'high', 'antigravity', 'a');
    const neonXhigh = getModelVisualIdentity('gemini-4-neon', 'xhigh', 'antigravity', 'a');
    const sonnet = getModelVisualIdentity('claude-sonnet-4-6', 'high', 'claude', 'b');

    assert.equal(makeFrame({ id: 'a', status: AgentStatus.IDLE }, neonLow).emissiveGate, neonEmissiveGate('low'));
    assert.equal(makeFrame({ id: 'a', status: AgentStatus.IDLE }, neonHigh).emissiveGate, neonEmissiveGate('high'));
    assert.equal(makeFrame({ id: 'a', status: AgentStatus.IDLE }, neonXhigh).emissiveGate, 1);
    assert.equal(makeFrame({ id: 'a', status: AgentStatus.IDLE, isDeparted: true }, neonXhigh).emissiveGate, 0);
    assert.equal(makeFrame({ id: 'b', status: AgentStatus.IDLE }, sonnet).emissiveGate, 1);
});

test('AgentSprite places Neon apex prism centered above head and emits it on layer 3 without atlas slot churn', (t) => {
    stubCanvasDocument(t);
    const sprite = new AgentSprite({
        id: 'hobotnica-neon-1',
        status: AgentStatus.IDLE,
        provider: 'antigravity',
        model: 'gemini-4-neon',
        effort: 'xhigh',
    }, { deferInitialTarget: true });
    sprite.motionScale = 0;

    const xhighId = getModelVisualIdentity('gemini-4-neon', 'xhigh', 'antigravity', sprite.agent.id);
    const bounds = { minX: 30, maxX: 62, minY: 20, maxY: 73 };
    sprite._layoutNeonPrismMark(xhighId, 100, 200, bounds, 92);

    assert.ok(sprite._neonPrismMark, 'xhigh Neon gets a floating prism mark');
    assert.equal(sprite._neonPrismMark.stamp.width, 7);
    assert.equal(sprite._neonPrismMark.stamp.height, 9);
    assert.equal(sprite._neonPrismMark.x, 100 + 46 - 3, 'centered horizontally on head axis');
    assert.equal(sprite._neonPrismMark.baseY, 200 + 20 - 9 - NEON_PRISM_GAP, 'hovers cleanly above sprite top');
    assert.equal(sprite._neonPrismMark.y, sprite._neonPrismMark.baseY, 'static under reduced motion');

    // Verify GPU record rides layer 3 (`hat` slot) as a shared individual texture with emissive companion.
    sprite._gpuFrameRecord = {
        id: `agent:${sprite.agent.id}`,
        stableKey: sprite.agent.id,
        alpha: 0.9,
        shadeExempt: false,
        frameGeometry: { dx: 100, dy: 200 },
    };
    const records = sprite.getGpuWorldRecords();
    const prism = records.find((r) => r.id === `${NEON_PRISM_ID_PREFIX}${sprite.agent.id}`);
    assert.ok(prism, 'GPU world records include the floating prism');
    assert.equal(prism.layer, 3, 'rides layer 3 (head slot)');
    assert.equal(prism.sourceKind, 'individual', 'uses shared individual texture outside agent frame atlas');
    assert.ok(prism.emissiveSource, 'carries emissive companion');
    assert.equal(prism.alpha, 0.9, 'tracks body fade alpha');

    const spriteId = 'agent.gemini.neon.c';
    sprite._layoutNeonPrismMark({ ...xhighId, spriteId }, 100, 200, { ...bounds, minY: 1 }, 92, 'celebrate', 2, 2);
    sprite._layerFrame = { hat: { key: 'cap', source: { width: 12, height: 8 }, x: 40, y: 12 } };
    const heads = sprite.getGpuWorldRecords().filter(r => r.layer === 3);
    assert.deepEqual(heads.map(r => r.id), [sprite._gpuFrameRecord.id + '-head', prism.id]);
    const [x, y] = anchors.models[spriteId].headApex.celebrate.e[2];
    assert.equal(heads[1].x, 100 + x - 3);
    assert.equal(heads[1].y, 200 + y - 9 - NEON_PRISM_GAP);

    // Lower effort tier clears the prism mark.
    const highId = getModelVisualIdentity('gemini-4-neon', 'high', 'antigravity', sprite.agent.id);
    sprite._layoutNeonPrismMark(highId, 100, 200, bounds, 92);
    assert.equal(sprite._neonPrismMark, null);
    assert.equal(sprite._neonPrismRecord(), null);

    // Departed Neon clears the prism mark even at xhigh.
    sprite.agent.isDeparted = true;
    sprite._layoutNeonPrismMark(xhighId, 100, 200, bounds, 92);
    assert.equal(sprite._neonPrismMark, null);
});
