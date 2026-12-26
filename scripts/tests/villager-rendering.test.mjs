import assert from 'node:assert/strict';
import test from 'node:test';
import { AgentSprite, drawFamiliarMotes } from '../../claudeville/src/presentation/character-mode/AgentSprite.js';
import { AssetManager } from '../../claudeville/src/presentation/character-mode/AssetManager.js';
import { AgentGpuOverlayRenderer } from '../../claudeville/src/presentation/character-mode/AgentGpuOverlayRenderer.js';
import { codexEquipmentCache } from '../../claudeville/src/presentation/character-mode/CodexEquipmentRenderer.js';
import { clearLayerCaches } from '../../claudeville/src/presentation/character-mode/AgentLayerRecords.js';

function context(canvas = {}) {
    return {
        canvas, globalAlpha: 1, rects: [], stamps: [],
        getTransform: () => ({ a: 1, d: 1, e: 0, f: 0 }),
        setTransform() {}, clearRect() {}, putImageData() {},
        getImageData(x, y, w, h) {
            const data = new Uint8ClampedArray(w * h * 4);
            if (w === 256) data[(128 * w + 128) * 4 + 3] = 255;
            return { data };
        },
        fillRect(...rect) { this.rects.push(rect); },
        drawImage(source) { this.stamps.push(source); },
        translate() {}, scale() {}, save() {}, restore() {}, fillText() {},
    };
}

function installCanvas(t) {
    const { document, ImageData } = globalThis;
    globalThis.ImageData = class {};
    globalThis.document = { createElement: () => ({ getContext() { return context(this); } }) };
    t.after(() => {
        Object.assign(globalThis, { document, ImageData });
        clearLayerCaches();
    });
}

test('shared weapon frames have no owner and a hit refreshes eviction order', t => {
    installCanvas(t);
    t.after(() => { codexEquipmentCache.frames.clear(); codexEquipmentCache.pixels = 0; });
    const frame = (key, profile) => AgentSprite.prototype._bakedWeaponFrame.call(
        { _spriteProfileKey: profile }, key, () => {}, {}, 1);
    const shared = frame('shared', 'leaving');
    assert.equal(shared.profileKey, undefined);
    const second = frame('second', 'other');
    assert.equal(frame('shared', 'remaining'), shared);
    assert.deepEqual([...codexEquipmentCache.frames.values()], [second, shared]);
    assert.equal(codexEquipmentCache.pixels, 18);
});

test('motes, sparkles, retry and portal rings and departure plaque paint integer pixels without paths', () => {
    const ctx = context();
    const host = { x: 42, y: 98, _placeX: 42, _placeY: 98, _zoom: 1,
        _statusVisual: () => null, _thoughtOwnsHead: () => false, behavior: { isRetryGlyphActive: () => true } };
    for (const provider of ['claude', 'gemini', 'codex', 'kimi', 'deepseek', 'grok', 'zai', 'unknown']) {
        drawFamiliarMotes(ctx, { parentSprite: host, childAgents: [{ id: provider, provider }] });
    }
    AgentSprite.prototype._drawArchiveSparkle.call(host, ctx, 8, 0.11);
    AgentSprite.prototype._drawRetryGlyph.call(host, ctx, 8);
    AgentSprite.prototype._drawConjureGesture.call(host, ctx, 2.4, 4.1, 0.7);
    new AgentGpuOverlayRenderer(host).drawDepartedTreatment(ctx);
    assert.ok(ctx.rects.length > 100);
    assert.ok(ctx.rects.every(rect => rect.every(Number.isInteger)));
});

function stripSprite(t) {
    installCanvas(t);
    const sheet = { width: 736, height: 920 };
    const sprite = new AgentSprite({
        id: 'effort-draw', provider: 'claude', model: 'claude-sonnet-4-5', status: 'idle',
    }, { deferInitialTarget: true, compositor: { spriteFor: () => sheet } });
    t.after(() => sprite.releaseRenderResources());
    const mark = { width: 8, height: 8 };
    const frames = [];
    Object.assign(sprite, {
        x: 100, y: 180, direction: 2, animState: 'idle', moving: false,
        _prepareSpriteCanvas: c => c,
        _getCellContentBounds: () => ({ minX: 20, minY: 16, maxX: 70, maxY: 86 }),
        _stableFootAnchor: () => ({ cx2: 92, maxY: 86 }),
        _stableContentWidth: () => 48,
        _actionStripPose: () => ({ source: sheet, group: 'read', frameIndex: 3, strip: { meta: {} },
            cell: { sx: 184, sy: 276, sw: 92, sh: 92 } }),
        _layoutGroundMarks() {}, _drawNameTag() {}, _drawToolGlyphBadge() { return true; },
        _drawPatinaAndWeatherBody() {}, _drawSignatureMark() {}, _drawStanceOverlay() {},
        _drawObservationSeal() {}, _drawTurnSand() {},
        _layoutClaudeHaloMark(...args) {
            frames.push(args.slice(6));
            this._claudeHaloMark = { stamp: mark, x: 1, y: 2, baseY: 2 };
        },
        _layoutProviderRegaliaMark(...args) {
            frames.push(args.slice(6));
            this._providerRegaliaMark = { source: mark, x: 1, y: 2, baseY: 2 };
        },
        _layoutNeonPrismMark(...args) {
            frames.push(args.slice(5, 8));
            this._neonPrismMark = { stamp: mark, x: 1, y: 2, baseY: 2 };
        },
    });
    return { sprite, mark, frames, sheet };
}

test('the drawn strip frame reaches each effort layout and night compensation covers all marks', t => {
    const { sprite, mark, frames, sheet } = stripSprite(t);
    const ctx = context();
    sprite._drawAtScreenPosition(ctx, 2);
    assert.deepEqual(frames, Array(3).fill(['read', 2, 3]));
    assert.deepEqual(ctx.stamps, [mark, mark, sheet, mark]);
    sprite.canvasBodyNight = { key: 'test-night' };
    const night = context();
    sprite._drawAtScreenPosition(night, 2);
    assert.equal(night.stamps.length, 4);
    assert.ok(night.stamps.every(source => source !== sheet && source !== mark));
    assert.equal(night.stamps[0], night.stamps[3]);
});

test('impostors, overview and off-screen eviction drop all borrowed strip references', t => {
    const { sprite } = stripSprite(t);
    const assets = new AssetManager();
    t.after(() => assets.dispose());
    const ctx = context();
    const makeStrip = id => {
        const image = { width: 736, height: 5060 };
        const strip = { image, channels: { albedo: image }, meta: {} };
        assets._commitActionStrip({ id, strip }, { generation: assets._loadGeneration });
        return strip;
    };
    let current = makeStrip('agent.first');
    sprite._actionStripPose = () => ({ source: current.image, group: 'read', frameIndex: 3,
        strip: current, cell: { sx: 184, sy: 276, sw: 92, sh: 92 } });
    sprite._drawBudgetImpostor = sprite._drawLowZoomImpostor = () => {};
    const verifyRelease = transition => {
        sprite.draw(ctx, 2);
        const cell = sprite.currentPoseCell();
        assert.equal(cell.canvas, current.image);
        assert.equal(sprite._frameGeometry.markPose.strip, current);
        assert.equal(sprite._gpuRecordArgs.pose.source, current.image);
        transition();
        assert.equal(cell.canvas, null);
        assert.equal(sprite.currentPoseCell(), null);
        assert.equal(sprite._frameGeometry.markPose, null);
        assert.equal(sprite._gpuRecordArgs.pose, null);
        assert.equal(sprite._gpuFrameRecord, null);
        assert.equal(sprite.gpuOverlayRenderer._liveFrameRecord, null);
    };
    verifyRelease(() => sprite.draw(ctx, 2, 'compact'));
    verifyRelease(() => sprite.draw(ctx, 0.5));
    sprite.setGpuWorldEnabled(true);
    sprite.draw(ctx, 2);
    assert.equal(sprite.gpuOverlayRenderer._liveFrameRecord.source, current.image);
    sprite.setGpuWorldEnabled(false);
    assert.equal(sprite.gpuOverlayRenderer._liveFrameRecord, null);
    sprite.setGpuWorldEnabled(true);
    current = makeStrip('agent.second');
    verifyRelease(() => {
        assets._releaseActionStrip('agent.first');
        assert.equal(sprite.currentPoseCell().canvas, current.image, 'old eviction spares the replacement pose');
        assert.equal(sprite.gpuOverlayRenderer._liveFrameRecord.source, current.image);
        assets._releaseActionStrip('agent.second');
    });
});
