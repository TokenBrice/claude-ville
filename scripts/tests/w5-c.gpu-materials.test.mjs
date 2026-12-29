import test from 'node:test';
import assert from 'node:assert/strict';

import { AgentGpuOverlayRenderer } from '../../claudeville/src/presentation/character-mode/AgentGpuOverlayRenderer.js';
import {
    DEFAULT_PROVIDER_MATERIAL_CLASS,
    gpuMaterialNameForProvider,
    packGpuAgentFrameAtlas,
} from '../../claudeville/src/presentation/character-mode/gpu/GpuSceneBuilder.js';
import { GpuWorldRenderer } from '../../claudeville/src/presentation/character-mode/gpu/GpuWorldRenderer.js';
import {
    createGpuTimingMetricsScratch,
    materialClassId,
    selectGpuTimingMetrics,
} from '../../claudeville/src/presentation/character-mode/gpu/GpuWorldPolicy.js';
import { SceneCategoryRegistry } from '../../claudeville/src/presentation/character-mode/SceneCategoryRegistry.js';
import { createPostFxFeed } from '../../claudeville/src/presentation/character-mode/postfx/PostFxFeed.js';

function fakeCanvas(width = 0, height = 0, drawLog = []) {
    const canvas = {
        width,
        height,
        getContext() {
            return {
                imageSmoothingEnabled: false,
                clearRect() {},
                fillRect() {},
                drawImage(...args) {
                    drawLog.push({ canvas, args });
                },
            };
        },
    };
    return canvas;
}

test('agent overlay and profile lookup use the provider table for every provider', () => {
    assert.equal(gpuMaterialNameForProvider('codex'), 'metal');
    assert.equal(gpuMaterialNameForProvider('gemini'), 'glass-rune');
    assert.equal(gpuMaterialNameForProvider('deepseek'), 'earth');
    assert.equal(gpuMaterialNameForProvider('zai'), 'fabric');
    assert.equal(gpuMaterialNameForProvider('unknown-provider'), DEFAULT_PROVIDER_MATERIAL_CLASS);

    const source = { width: 16, height: 16 };
    const material = { width: 16, height: 16 };
    const emissive = { width: 16, height: 16 };
    const occluder = { width: 16, height: 16 };
    const packed = { width: 16, height: 16 };
    const host = {
        gpuWorldEnabled: true,
        spriteCanvas: source,
        _gpuBaseSpriteCanvas: source,
        agent: { id: 'gemini-1', provider: 'gemini', status: 'idle', isDeparted: false },
        assets: {
            assetVersion: 'assets-v1',
            getSidecar(_id, channel) {
                return { material, emissive, occluder }[channel] || null;
            },
        },
        // B.2 — material and occluder travel as one packed geometry map.
        _packedGeometrySource(materialSource, occluderSource) {
            return materialSource === material && occluderSource === occluder ? packed : null;
        },
        _authoredEmissionSource: channel => channel,
    };
    const overlay = new AgentGpuOverlayRenderer(host);
    overlay.setFrameRecord({
        cell: { sx: 0, sy: 0, sw: 8, sh: 8 },
        dx: 10,
        dy: 20,
        drawScale: 1,
        profileKey: 'gemini-profile',
        spriteId: 'agent.gemini.base',
    });

    assert.equal(host._gpuFrameRecord.material, 'glass-rune');
    assert.equal(host._gpuFrameRecord.materialSource, packed);
    assert.equal(host._gpuFrameRecord.packedGeometry, true);
    assert.equal(host._gpuFrameRecord.emissiveSource, emissive);
    assert.equal(host._gpuFrameRecord.channelRevision, 'assets-v1');
});

test('agent atlas packing preserves matching authored material and emissive frames', () => {
    const previousDocument = globalThis.document;
    const drawLog = [];
    globalThis.document = { createElement: () => fakeCanvas(0, 0, drawLog) };
    try {
        const record = {
            id: 'agent:gemini-1',
            stableKey: 'gemini-1',
            textureKey: 'agent-sheet:gemini',
            source: fakeCanvas(8, 8, drawLog),
            materialSource: fakeCanvas(8, 8, drawLog),
            emissiveSource: fakeCanvas(8, 8, drawLog),
            sourceWidth: 8,
            sourceHeight: 8,
            sx: 0,
            sy: 0,
            sw: 8,
            sh: 8,
            width: 8,
            height: 8,
            textureRevision: 'profile-v1',
            channelRevision: 'assets-v1',
            sidecarRevision: 'assets-v1',
        };
        const renderer = { agentSprites: new Map([['gemini-1', {}]]) };
        const [packed] = packGpuAgentFrameAtlas(renderer, [record]);

        assert.equal(packed.source, renderer._gpuAgentFrameAtlas);
        assert.equal(packed.materialSource, renderer._gpuAgentMaterialAtlas);
        assert.equal(packed.emissiveSource, renderer._gpuAgentEmissiveAtlas);
        assert.equal(packed.sidecarKey, 'agent-frame-atlas:channels');
        assert.ok(drawLog.length >= 3, 'albedo, material, and emissive atlases should all be populated');
    } finally {
        if (previousDocument === undefined) delete globalThis.document;
        else globalThis.document = previousDocument;
    }
});

test('agent atlas revisions expose changed slots for incremental GPU uploads', () => {
    const previousDocument = globalThis.document;
    globalThis.document = { createElement: () => fakeCanvas() };
    try {
        const source = fakeCanvas(16, 16);
        const record = {
            id: 'agent:codex-1',
            textureKey: 'agent-sheet:codex',
            source,
            sourceWidth: 16,
            sourceHeight: 16,
            sx: 0,
            sy: 0,
            sw: 8,
            sh: 8,
            width: 8,
            height: 8,
            textureRevision: 'frame-1',
        };
        const renderer = { agentSprites: new Map([['codex-1', {}]]) };
        packGpuAgentFrameAtlas(renderer, [record]);

        renderer._gpuAgentAtlasUpdatedAt = -Infinity;
        record.source = source;
        record.sx = 8;
        record.textureRevision = 'frame-2';
        const [packed] = packGpuAgentFrameAtlas(renderer, [record]);

        // B.2 — the changed frame uploads as a sub-rect of the atlas itself:
        // FP-6, into the next cell of the body's resident band (cell 1 of a
        // 2-column grid), and the record samples it there.
        assert.equal(packed.textureUpdates.length, 1);
        const [update] = packed.textureUpdates;
        assert.deepEqual(
            { x: update.x, y: update.y, sx: update.sx, sy: update.sy, width: update.width, height: update.height },
            { x: 8, y: 0, sx: 8, sy: 0, width: 8, height: 8 },
        );
        assert.equal(update.source, renderer._gpuAgentFrameAtlas);
        assert.deepEqual([packed.sx, packed.sy], [8, 0]);

        // FP-6 — back to a frame the band holds: re-sampled, no draw, no
        // upload, no texture revision.
        const revision = packed.textureRevision;
        // (The overlay rebuilds each record per frame; restore the sheet fields.)
        renderer._gpuAgentAtlasUpdatedAt = -Infinity;
        Object.assign(record, { source, textureKey: 'agent-sheet:codex', sx: 0, sy: 0, textureRevision: 'frame-1' });
        const [back] = packGpuAgentFrameAtlas(renderer, [record]);
        assert.equal(back.textureUpdates.length, 0);
        assert.equal(back.textureRevision, revision);
        assert.deepEqual([back.sx, back.sy], [0, 0]);
    } finally {
        if (previousDocument === undefined) delete globalThis.document;
        else globalThis.document = previousDocument;
    }
});

test('GPU textures use slot uploads after allocating atlas storage', () => {
    const calls = { full: 0, sub: 0 };
    const gl = {
        TEXTURE_2D: 1,
        TEXTURE_MIN_FILTER: 2,
        TEXTURE_MAG_FILTER: 3,
        TEXTURE_WRAP_S: 4,
        TEXTURE_WRAP_T: 5,
        NEAREST: 6,
        CLAMP_TO_EDGE: 7,
        UNPACK_PREMULTIPLY_ALPHA_WEBGL: 8,
        UNPACK_FLIP_Y_WEBGL: 9,
        RGBA: 10,
        UNSIGNED_BYTE: 11,
        createTexture: () => ({}),
        bindTexture() {},
        texParameteri() {},
        pixelStorei() {},
        texImage2D() { calls.full++; },
        texSubImage2D() { calls.sub++; },
    };
    const renderer = Object.create(GpuWorldRenderer.prototype);
    Object.assign(renderer, {
        gl,
        frames: 0,
        uploads: 0,
        uploadBytes: 0,
        _frameUploadMs: 0,
        _textureEntries: new Map(),
        _updateTextureBytes() {},
    });
    const atlas = fakeCanvas(64, 64);
    const slot = fakeCanvas(8, 8);

    renderer._textureFor('agent-frame-atlas', atlas, 1);
    renderer.frames++;
    renderer._textureFor('agent-frame-atlas', atlas, 2, [{
        x: 8,
        y: 16,
        width: 8,
        height: 8,
        source: slot,
        baseRevision: 1,
    }]);
    renderer.frames++;
    renderer._textureFor('agent-frame-atlas', atlas, 3, [{
        x: 60,
        y: 60,
        width: 8,
        height: 8,
        source: slot,
        baseRevision: 2,
    }]);

    assert.deepEqual(calls, { full: 2, sub: 1 });
    assert.equal(renderer.uploadBytes, (64 * 64 * 4 * 2) + (8 * 8 * 4));
});

test('frame feeds reuse light slots, scene registry containers, and timing envelopes', () => {
    const feed = createPostFxFeed();
    const renderer = {
        canvas: { width: 320, height: 200, _claudeVilleDpr: 1 },
        camera: { zoom: 1, worldToScreen(x, y) { return { x, y }; } },
        _frameLightSources: {
            ambient: [{ id: 'forge', x: 80, y: 80, color: '#ff8033' }],
        },
    };
    const firstLights = feed.build({ renderer, nowMs: 1 }).lights;
    const firstSlot = firstLights[0];
    const secondLights = feed.build({ renderer, nowMs: 2 }).lights;
    assert.equal(secondLights, firstLights);
    assert.equal(secondLights[0], firstSlot);
    feed.dispose();

    const category = {
        id: 'scratch-category',
        sortBand: 1,
        enumerate: () => [{ id: 'item' }],
        emitSceneCommands: () => ({ type: 'noop' }),
        canvasFallback() {},
        unsupported: 'overlay-safe',
    };
    const registry = new SceneCategoryRegistry([category]);
    const frame = registry.enumerate();
    const resolution = registry.resolve(frame, { id: 'gpu', supportsSceneCommands: () => true });
    const nextFrame = registry.enumerate();
    const nextResolution = registry.resolve(nextFrame, { id: 'gpu', supportsSceneCommands: () => true });
    assert.equal(nextFrame, frame);
    assert.equal(nextResolution, resolution);
    assert.equal(nextResolution.categories[0], resolution.categories[0]);
    assert.equal(nextResolution.nativeCommandBatches[0], resolution.nativeCommandBatches[0]);

    const timingScratch = createGpuTimingMetricsScratch();
    const cpu = selectGpuTimingMetrics({ shaderCpuMs: 3 }, timingScratch);
    const gpu = selectGpuTimingMetrics({ gpuTimerSupported: true, gpuMs: 8 }, timingScratch);
    assert.equal(cpu, timingScratch.cpu);
    assert.equal(gpu, timingScratch.gpu);
    assert.deepEqual(cpu.metrics, { uploadMs: 0, frameGapMs: 0, shaderCpuMs: 3 });
    assert.deepEqual(gpu.metrics, { uploadMs: 0, frameGapMs: 0, gpuMs: 8 });
});

test('provider material fallback still resolves to a stable numeric class id', () => {
    assert.equal(materialClassId(gpuMaterialNameForProvider('gemini')), materialClassId('glass-rune'));
    assert.equal(materialClassId(gpuMaterialNameForProvider('unlisted')), materialClassId('unlit'));
});
