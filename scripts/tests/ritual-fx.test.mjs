import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

import { AgentStatus } from '../../claudeville/src/domain/value-objects/AgentStatus.js';
import { AgentSprite } from '../../claudeville/src/presentation/character-mode/AgentSprite.js';
import {
    getActiveMarkGovernor,
    setActiveMarkGovernor,
} from '../../claudeville/src/presentation/character-mode/MarkGovernor.js';
import { ritualDownbeat } from '../../claudeville/src/presentation/character-mode/RitualConductor.js';
import {
    PROVIDER_RITUAL_OVERLAY_IDS,
    RITUAL_FX_FRAME_COUNT,
    RITUAL_FX_FRAME_SIZE,
    RITUAL_FX_ID_PREFIX,
    drawWorkDownbeat,
    resolveWorkDownbeatStrip,
    ritualDownbeatFrameIndex,
    ritualOverlayIdForProvider,
} from '../../claudeville/src/presentation/character-mode/WorkDownbeats.js';
import { readPng } from '../sprites/lib/png.mjs';
import { spritesRoot } from '../sprites/manifest-utils.mjs';

function makeRecordingCtx() {
    const calls = {
        fills: [],
        draws: [],
        translates: [],
        scales: [],
    };
    const stack = [];
    const ctx = {
        globalAlpha: 1,
        fillStyle: '',
        imageSmoothingEnabled: true,
        calls,
        save() {
            stack.push({
                globalAlpha: this.globalAlpha,
                imageSmoothingEnabled: this.imageSmoothingEnabled,
            });
        },
        restore() {
            const prev = stack.pop();
            if (prev) {
                this.globalAlpha = prev.globalAlpha;
                this.imageSmoothingEnabled = prev.imageSmoothingEnabled;
            }
        },
        translate(x, y) {
            calls.translates.push({ x, y });
        },
        scale(sx, sy) {
            calls.scales.push({ sx, sy });
        },
        fillRect(x, y, w, h) {
            calls.fills.push({ x, y, w, h, fillStyle: this.fillStyle, alpha: this.globalAlpha });
        },
        drawImage(img, sx, sy, sw, sh, dx, dy, dw, dh) {
            calls.draws.push({
                img,
                sx,
                sy,
                sw,
                sh,
                dx,
                dy,
                dw,
                dh,
                alpha: this.globalAlpha,
                smoothing: this.imageSmoothingEnabled,
            });
        },
    };
    return ctx;
}

function makeFakeAssets(providerKey = 'claude') {
    const id = PROVIDER_RITUAL_OVERLAY_IDS[providerKey];
    const strip = { width: 128, height: 32, tag: `strip:${providerKey}` };
    const emissive = { width: 128, height: 32, tag: `emissive:${providerKey}` };
    return {
        id,
        strip,
        emissive,
        assets: {
            assetVersion: 'v74',
            get: (key) => (key === id ? strip : null),
            getSidecar: (key, ch) => (key === id && ch === 'emissive' ? emissive : null),
        },
    };
}

test('all 7 NB3-authored provider ritual FX strips and emissive sidecars satisfy dimensions, 4-frame coverage, binary alpha, and bounded emission', () => {
    const providers = ['claude', 'codex', 'deepseek', 'gemini', 'grok', 'kimi', 'zai'];
    assert.deepEqual(Object.keys(PROVIDER_RITUAL_OVERLAY_IDS).sort(), providers);

    for (const provider of providers) {
        const overlayId = PROVIDER_RITUAL_OVERLAY_IDS[provider];
        const albedoPath = join(spritesRoot, 'overlays', `${overlayId}.png`);
        const emissivePath = join(spritesRoot, 'overlays', `${overlayId}.emissive.png`);
        assert.ok(existsSync(albedoPath), `missing albedo ${albedoPath}`);
        assert.ok(existsSync(emissivePath), `missing emissive ${emissivePath}`);

        const albedo = readPng(albedoPath);
        const emissive = readPng(emissivePath);
        assert.equal(albedo.width, RITUAL_FX_FRAME_SIZE * RITUAL_FX_FRAME_COUNT, `${overlayId} width`);
        assert.equal(albedo.height, RITUAL_FX_FRAME_SIZE, `${overlayId} height`);
        assert.equal(emissive.width, albedo.width, `${overlayId} emissive width`);
        assert.equal(emissive.height, albedo.height, `${overlayId} emissive height`);

        // Outer corners stay transparent (never a solid block).
        for (const [cx, cy] of [[0, 0], [albedo.width - 1, 0], [0, albedo.height - 1], [albedo.width - 1, albedo.height - 1]]) {
            assert.equal(albedo.data[(cy * albedo.width + cx) * 4 + 3], 0, `${overlayId} corner (${cx},${cy}) transparent`);
        }

        const colors = new Set();
        let opaqueTotal = 0;
        let emissiveTotal = 0;
        let maxEmissiveAlpha = 0;
        let darkInkTotal = 0;
        const frameOpaque = [0, 0, 0, 0];

        for (let y = 0; y < albedo.height; y++) {
            for (let x = 0; x < albedo.width; x++) {
                const i = (y * albedo.width + x) * 4;
                const a = albedo.data[i + 3];
                const ea = emissive.data[i + 3];
                assert.ok(a === 0 || a === 255, `${overlayId} binary alpha at (${x},${y})`);
                assert.ok(ea <= a, `${overlayId} emissive stays inside base alpha at (${x},${y})`);
                if (a === 255) {
                    opaqueTotal++;
                    const frameIdx = Math.floor(x / RITUAL_FX_FRAME_SIZE);
                    const fx0 = frameIdx * RITUAL_FX_FRAME_SIZE;
                    frameOpaque[frameIdx]++;
                    colors.add((albedo.data[i] << 16) | (albedo.data[i + 1] << 8) | albedo.data[i + 2]);
                    const isEdge = x === fx0 || x === fx0 + RITUAL_FX_FRAME_SIZE - 1 || y === 0 || y === albedo.height - 1
                        || albedo.data[(y * albedo.width + x - 1) * 4 + 3] === 0
                        || albedo.data[(y * albedo.width + x + 1) * 4 + 3] === 0
                        || albedo.data[((y - 1) * albedo.width + x) * 4 + 3] === 0
                        || albedo.data[((y + 1) * albedo.width + x) * 4 + 3] === 0;
                    if (isEdge) {
                        assert.equal(ea, 0, `${overlayId} exterior silhouette edge never emits at (${x},${y})`);
                    }
                    if (albedo.data[i] === 6 && albedo.data[i + 1] === 4 && albedo.data[i + 2] === 2) {
                        darkInkTotal++;
                        assert.equal(ea, 0, `${overlayId} #060402 ink never emits`);
                    }
                }
                if (ea > 0) {
                    emissiveTotal++;
                    if (ea > maxEmissiveAlpha) maxEmissiveAlpha = ea;
                }
            }
        }

        assert.ok(colors.size <= 48, `${overlayId} respects statusOverlays 48-colour cap (${colors.size})`);
        assert.ok(darkInkTotal >= 100, `${overlayId} has crisp #060402 keyline grounding (${darkInkTotal} px)`);
        assert.ok(emissiveTotal > 100, `${overlayId} has rich core emissive pixels (${emissiveTotal})`);
        assert.ok(emissiveTotal < opaqueTotal, `${overlayId} keeps non-emissive dark contrast`);
        assert.ok(maxEmissiveAlpha <= 144, `${overlayId} stays below Tier-A ceiling (${maxEmissiveAlpha})`);
        for (let f = 0; f < 4; f++) {
            assert.ok(frameOpaque[f] >= 20, `${overlayId} frame ${f} has visible pixel art (${frameOpaque[f]} px)`);
        }
        assert.ok(frameOpaque[1] > frameOpaque[0] && frameOpaque[1] > frameOpaque[3], `${overlayId} peak frame 1 is fullest`);
    }
});

test('ritualOverlayIdForProvider normalizes all 7 provider families and returns null for others', () => {
    assert.equal(ritualOverlayIdForProvider('claude'), 'overlay.ritual.claude');
    assert.equal(ritualOverlayIdForProvider('CLAUDE'), 'overlay.ritual.claude');
    assert.equal(ritualOverlayIdForProvider('codex'), 'overlay.ritual.codex');
    assert.equal(ritualOverlayIdForProvider('openai'), 'overlay.ritual.codex');
    assert.equal(ritualOverlayIdForProvider('deepseek'), 'overlay.ritual.deepseek');
    assert.equal(ritualOverlayIdForProvider('gemini'), 'overlay.ritual.gemini');
    assert.equal(ritualOverlayIdForProvider('antigravity'), 'overlay.ritual.gemini');
    assert.equal(ritualOverlayIdForProvider('grok'), 'overlay.ritual.grok');
    assert.equal(ritualOverlayIdForProvider('zai'), 'overlay.ritual.zai');
    assert.equal(ritualOverlayIdForProvider('glm'), 'overlay.ritual.zai');
    assert.equal(ritualOverlayIdForProvider('kimi'), 'overlay.ritual.kimi');
    assert.equal(ritualOverlayIdForProvider('Moonshot'), 'overlay.ritual.kimi');

    for (const other of ['opencode', 'omp', '', null, undefined]) {
        assert.equal(ritualOverlayIdForProvider(other), null, `${String(other)} keeps procedural marks`);
    }
});

test('ritualDownbeatFrameIndex maps anticipation, peak, and follow steps deterministically to frames 0..3', () => {
    assert.equal(ritualDownbeatFrameIndex({ phase: 'anticipation', step: 0 }), 0);
    assert.equal(ritualDownbeatFrameIndex({ phase: 'anticipation', step: 2 }), 0);
    assert.equal(ritualDownbeatFrameIndex({ phase: 'peak', step: 0 }), 1);
    assert.equal(ritualDownbeatFrameIndex({ phase: 'follow', step: 0 }), 2);
    assert.equal(ritualDownbeatFrameIndex({ phase: 'follow', step: 1 }), 2);
    assert.equal(ritualDownbeatFrameIndex({ phase: 'follow', step: 2 }), 3);
    assert.equal(ritualDownbeatFrameIndex({ phase: 'follow', step: 3 }), 3);
    assert.equal(ritualDownbeatFrameIndex({ phase: 'done', step: 0 }), -1);
    assert.equal(ritualDownbeatFrameIndex(null), -1);
});

test('drawWorkDownbeat blits loaded 32x32 frames across phases, mirrors for side < 0, respects MarkGovernor, and falls back procedurally', (t) => {
    const prevGov = getActiveMarkGovernor();
    t.after(() => setActiveMarkGovernor(prevGov));
    setActiveMarkGovernor(null);

    // Hammer period is 460ms; beat 2 strikes at t = 920ms (anticipation 800..919, peak 920..989, follow 990..1199).
    const ritual = { pose: 'hammer', phase: 'playing', beatOrigin: 0, motionEnabled: true };
    const { strip, assets } = makeFakeAssets('gemini');

    const expectedSamples = [
        { now: 830, expectedPhase: 'anticipation', expectedFrame: 0 },
        { now: 930, expectedPhase: 'peak', expectedFrame: 1 },
        { now: 1020, expectedPhase: 'follow', expectedFrame: 2 },
        { now: 1150, expectedPhase: 'follow', expectedFrame: 3 },
    ];

    for (const sample of expectedSamples) {
        const beat = ritualDownbeat(ritual, sample.now);
        assert.ok(beat && beat.phase === sample.expectedPhase, `beat at ${sample.now} is ${sample.expectedPhase}`);
        const ctx = makeRecordingCtx();
        const drawn = drawWorkDownbeat(ctx, ritual, 100, 100, {
            side: 1,
            scale: 2,
            now: sample.now,
            provider: 'antigravity',
            assets,
        });
        assert.equal(drawn, true);
        assert.equal(ctx.calls.fills.length, 0, 'loaded strip skips procedural fillRect fallback');
        assert.equal(ctx.calls.draws.length, 1);
        const d = ctx.calls.draws[0];
        assert.equal(d.img, strip);
        assert.equal(d.sx, sample.expectedFrame * 32);
        assert.equal(d.sy, 0);
        assert.equal(d.sw, 32);
        assert.equal(d.sh, 32);
        assert.equal(d.dw, 64);
        assert.equal(d.dh, 64);
        // Hammer strike offset is (+4, -4) * scale 2 => (108, 92); centered by half=32 => (76, 60).
        assert.equal(d.dx, 108 - 32);
        assert.equal(d.dy, 92 - 32);
        assert.equal(d.smoothing, false);
        assert.equal(d.alpha, beat.alpha);
    }

    // Horizontal mirroring when facing left (`side < 0`).
    const leftCtx = makeRecordingCtx();
    assert.equal(
        drawWorkDownbeat(leftCtx, ritual, 100, 100, { side: -1, scale: 1, now: 930, provider: 'gemini', assets }),
        true,
    );
    assert.deepEqual(leftCtx.calls.translates, [{ x: 96, y: 96 }]);
    assert.deepEqual(leftCtx.calls.scales, [{ sx: -1, sy: 1 }]);
    assert.equal(leftCtx.calls.draws[0].dx, -16);
    assert.equal(leftCtx.calls.draws[0].dy, -16);

    // MarkGovernor shedding blocks strip draw; alpha scaling propagates.
    setActiveMarkGovernor({ admit: () => ({ draw: false, alpha: 0 }) });
    const shedCtx = makeRecordingCtx();
    assert.equal(
        drawWorkDownbeat(shedCtx, ritual, 100, 100, { side: 1, scale: 1, now: 930, provider: 'gemini', assets }),
        false,
    );
    assert.equal(shedCtx.calls.draws.length, 0);

    setActiveMarkGovernor({ admit: () => ({ draw: true, alpha: 0.5 }) });
    const scaledCtx = makeRecordingCtx();
    assert.equal(
        drawWorkDownbeat(scaledCtx, ritual, 100, 100, { side: 1, scale: 1, now: 930, provider: 'gemini', assets }),
        true,
    );
    assert.equal(scaledCtx.calls.draws[0].alpha, 0.5);
    setActiveMarkGovernor(null);

    // Fallback to procedural marks when provider has no strip family or strip is unloaded.
    const otherCtx = makeRecordingCtx();
    assert.equal(
        drawWorkDownbeat(otherCtx, ritual, 100, 100, { side: 1, scale: 1, now: 930, provider: 'opencode', assets }),
        true,
    );
    assert.equal(otherCtx.calls.draws.length, 0);
    assert.ok(otherCtx.calls.fills.length > 0, 'provider without a strip family uses procedural marks');

    const unloadedCtx = makeRecordingCtx();
    assert.equal(
        drawWorkDownbeat(unloadedCtx, ritual, 100, 100, { side: 1, scale: 1, now: 930, provider: 'claude', assets }),
        true,
    );
    assert.equal(unloadedCtx.calls.draws.length, 0);
    assert.ok(unloadedCtx.calls.fills.length > 0, 'unloaded strip falls back to procedural marks');

    // Reduced motion never draws.
    const reducedCtx = makeRecordingCtx();
    assert.equal(
        drawWorkDownbeat(reducedCtx, { ...ritual, motionEnabled: false }, 100, 100, {
            side: 1, scale: 1, now: 930, provider: 'gemini', assets,
        }),
        false,
    );
    assert.equal(reducedCtx.calls.draws.length, 0);
    assert.equal(reducedCtx.calls.fills.length, 0);
});

test('AgentSprite wires Canvas 2D and GPU Layer-5 emissive ritual FX with zero double-draw and reduced-motion guard', (t) => {
    const prevGov = getActiveMarkGovernor();
    const realDateNow = Date.now;
    t.after(() => {
        setActiveMarkGovernor(prevGov);
        Date.now = realDateNow;
    });
    setActiveMarkGovernor(null);
    Date.now = () => 930;

    const { strip, emissive, assets } = makeFakeAssets('codex');
    const sprite = new AgentSprite({
        id: 'codex-ritual-1',
        status: AgentStatus.WORKING,
        provider: 'openai',
        model: 'gpt-6.2-sol',
    }, { deferInitialTarget: true, assets });
    sprite.direction = 2; // east -> sideSign = +1
    sprite.motionScale = 1;
    sprite._toolRitual = {
        pose: 'hammer',
        phase: 'playing',
        beatOrigin: 0,
        motionEnabled: true,
    };
    const frameGeometry = {
        dx: 100,
        dy: 200,
        drawScale: 1,
        bounds: { minX: 20, maxX: 72, minY: 16, maxY: 80 },
    };

    // 1. Canvas 2D path blits the loaded Codex ritual strip.
    sprite.setGpuWorldEnabled(false);
    const canvasCtx = makeRecordingCtx();
    sprite._drawToolRitualOverlay(canvasCtx, frameGeometry);
    assert.equal(canvasCtx.calls.draws.length, 1, 'Canvas 2D blits loaded ritual strip');
    assert.equal(canvasCtx.calls.draws[0].img, strip);
    assert.equal(canvasCtx.calls.draws[0].sx, 32, 'peak frame 1');

    // 2. GPU resident mode emits Layer-5 emissive record and skips duplicate Canvas blit.
    sprite.setGpuWorldEnabled(true);
    sprite._gpuFrameRecord = {
        id: `agent:${sprite.agent.id}`,
        stableKey: sprite.agent.id,
        alpha: 0.9,
        shadeExempt: false,
        frameGeometry,
    };
    const gpuRecords = sprite.getGpuWorldRecords();
    const ritualIdx = gpuRecords.findIndex((r) => r.id === `${RITUAL_FX_ID_PREFIX}${sprite.agent.id}`);
    const bodyIdx = gpuRecords.findIndex((r) => r.id === `agent:${sprite.agent.id}`);
    assert.ok(ritualIdx > bodyIdx, 'ritual FX emits on Layer 5 in front of body');
    const rec = gpuRecords[ritualIdx];
    assert.equal(rec.layer, 5);
    assert.equal(rec.source, strip);
    assert.equal(rec.emissiveSource, emissive);
    assert.equal(rec.sx, 32);
    assert.equal(rec.sw, 32);
    assert.equal(rec.sh, 32);
    assert.equal(rec.writesDepth, false);
    assert.equal(rec.occluder, 0);
    assert.equal(rec.shadeExempt, true);
    assert.equal(sprite._ritualDownbeatGpuOwned, true);

    const overlayCtx = makeRecordingCtx();
    sprite._drawToolRitualOverlay(overlayCtx, frameGeometry);
    assert.equal(overlayCtx.calls.draws.length, 0, 'zero double-draw when GPU owns ritual FX');
    assert.equal(sprite._ritualDownbeatGpuOwned, false, 'ownership flag resets after overlay pass');

    // 3. Reduced motion (`motionScale === 0`) emits neither GPU record nor Canvas blit.
    sprite.motionScale = 0;
    const reducedGpu = sprite.getGpuWorldRecords();
    assert.equal(
        reducedGpu.some((r) => r.id === `${RITUAL_FX_ID_PREFIX}${sprite.agent.id}`),
        false,
        'no GPU ritual FX record under reduced motion',
    );
    const reducedCanvas = makeRecordingCtx();
    sprite.setGpuWorldEnabled(false);
    sprite._drawToolRitualOverlay(reducedCanvas, frameGeometry);
    assert.equal(reducedCanvas.calls.draws.length, 0, 'no Canvas ritual strip under reduced motion');

    // 4. resolveWorkDownbeatStrip returns null when strip is absent.
    assert.equal(
        resolveWorkDownbeatStrip(sprite._toolRitual, 100, 100, { now: 930, provider: 'deepseek', assets }),
        null,
    );
});

test('hosted GLM on OpenCode and Kimi on OMP strike their authored rituals on Canvas and GPU (visual-identity palette, not CLI provider)', (t) => {
    const prevGov = getActiveMarkGovernor();
    const realDateNow = Date.now;
    t.after(() => {
        setActiveMarkGovernor(prevGov);
        Date.now = realDateNow;
    });
    setActiveMarkGovernor(null);
    Date.now = () => 930;

    const cases = [
        { family: 'zai', provider: 'opencode', model: 'zai/glm-5.4' },
        { family: 'kimi', provider: 'omp', model: 'kimi-k3.1-pro' },
    ];
    for (const { family, provider, model } of cases) {
        // The CLI provider alone names no ritual family: the regression.
        assert.equal(ritualOverlayIdForProvider(provider), null, `${provider} is a host, not a ritual family`);
        const { strip, emissive, assets } = makeFakeAssets(family);
        const sprite = new AgentSprite({
            id: `${family}-hosted-ritual`,
            status: AgentStatus.WORKING,
            provider,
            model,
        }, { deferInitialTarget: true, assets });
        sprite.direction = 2;
        sprite.motionScale = 1;
        sprite._toolRitual = { pose: 'hammer', phase: 'playing', beatOrigin: 0, motionEnabled: true };
        const frameGeometry = { dx: 100, dy: 200, drawScale: 1, bounds: { minX: 20, maxX: 72, minY: 16, maxY: 80 } };
        assert.equal(sprite._ritualProvider(), family, `${model} on ${provider} resolves the ${family} ritual`);

        // Canvas 2D: the authored strip, not the procedural fallback.
        sprite.setGpuWorldEnabled(false);
        const canvasCtx = makeRecordingCtx();
        sprite._drawToolRitualOverlay(canvasCtx, frameGeometry);
        assert.equal(canvasCtx.calls.draws.length, 1, `${family}: Canvas blits the authored ritual strip`);
        assert.equal(canvasCtx.calls.draws[0].img, strip);
        assert.equal(canvasCtx.calls.draws[0].sx, 32, `${family}: peak frame 1`);

        // GPU Layer 5: the same strip with its emissive sidecar.
        sprite.setGpuWorldEnabled(true);
        sprite._gpuFrameRecord = { id: `agent:${sprite.agent.id}`, stableKey: sprite.agent.id, alpha: 1, shadeExempt: false, frameGeometry };
        const rec = sprite.getGpuWorldRecords().find((r) => r.id === `${RITUAL_FX_ID_PREFIX}${sprite.agent.id}`);
        assert.ok(rec, `${family}: GPU ritual record emitted`);
        assert.equal(rec.source, strip);
        assert.equal(rec.emissiveSource, emissive);
        assert.equal(rec.sx, 32);
    }

    // A model with no ritual family keeps its CLI provider's (codex on openai).
    const codex = new AgentSprite({ id: 'codex-keep', status: AgentStatus.WORKING, provider: 'openai', model: 'gpt-6.2-sol' },
        { deferInitialTarget: true, assets: makeFakeAssets('codex').assets });
    assert.equal(codex._ritualProvider(), 'codex');
});
