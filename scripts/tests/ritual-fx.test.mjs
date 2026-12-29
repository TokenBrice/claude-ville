import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

import { EFFECT_COLORS } from '../../claudeville/src/config/artPalette.js';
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
        { now: 1020, expectedPhase: 'follow', expectedFrame: 2, drift: [2, -2] },
        { now: 1150, expectedPhase: 'follow', expectedFrame: 3, drift: [10, -4] },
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
        assert.deepEqual(ctx.calls.fills, beat.phase === 'peak' ? [
            { x: 105, y: 94, w: 6, h: 1, fillStyle: EFFECT_COLORS.work[1], alpha: 1 },
            { x: 107, y: 93, w: 2, h: 1, fillStyle: EFFECT_COLORS.work[2], alpha: 1 },
        ] : [], 'only a warm contact lip at the peak, never the procedural burst');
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
        const [dx, dy] = sample.drift ?? [0, 0];
        assert.equal(d.dx, 108 - 32 + dx);
        assert.equal(d.dy, 92 - 32 + dy);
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
    assert.deepEqual(shedCtx.calls.fills, []);

    setActiveMarkGovernor({ admit: () => ({ draw: true, alpha: 0.5 }) });
    const scaledCtx = makeRecordingCtx();
    assert.equal(
        drawWorkDownbeat(scaledCtx, ritual, 100, 100, { side: 1, scale: 1, now: 930, provider: 'gemini', assets }),
        true,
    );
    assert.equal(scaledCtx.calls.draws[0].alpha, 0.5);
    assert.deepEqual(scaledCtx.calls.fills.map(f => f.alpha), [0.5, 0.5]);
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

test('provider frames follow the tool in both directions, with the same decay on Canvas and GPU', () => {
    const { assets, emissive } = makeFakeAssets('claude');
    const paths = {
        strike: [[1, -1], [3, -2], [5, -2]],
        tinker: [[0, -1], [1, -2], [2, 0]],
        gaze: [[0, -1], [0, -3], [0, -5]],
    };
    for (const [contact, path] of Object.entries(paths)) {
        const ritual = { pose: 'hammer', phase: 'playing', beatOrigin: 0, stripGroup: contact };
        for (const side of [1, -1]) {
            for (const [step, [dx, dy]] of path.entries()) {
                const options = { contact, side, now: 990 + step * 70, assets, provider: 'claude' };
                const mark = resolveWorkDownbeatStrip(ritual, 50, 60, options);
                assert.deepEqual([mark.x, mark.y], [34 + side * dx, 44 + dy]);
                assert.equal(mark.emissive, emissive);
                assert.equal(mark.alpha, [1, 0.66, 0.33][step]);
                const ctx = makeRecordingCtx();
                drawWorkDownbeat(ctx, ritual, 50, 60, options);
                const blit = ctx.calls.draws[0];
                assert.equal(blit.alpha, mark.alpha);
                const origin = ctx.calls.translates[0] ?? { x: 0, y: 0 };
                assert.deepEqual([origin.x + blit.dx, origin.y + blit.dy], [mark.x, mark.y]);
                assert.deepEqual(ctx.calls.fills, []);
            }
        }
        // A missing body strip keeps the tool class even at a shared building.
        const peak = resolveWorkDownbeatStrip(ritual, 50, 60, { now: 920, assets, provider: 'claude' });
        assert.equal(peak.forgeContact, contact === 'strike');
        const late = resolveWorkDownbeatStrip(ritual, 50, 60, { now: 1150, assets, provider: 'claude' });
        assert.deepEqual([late.x - peak.x, late.y - peak.y], path[2]);
    }
});

test('an Archive reader has one book through body strip loading, stale and reduced frames on both backends', t => {
    t.mock.method(Date, 'now', () => 900);
    const { assets } = makeFakeAssets('claude');
    const sheet = { width: 736, height: 920 };
    const read = { image: { width: 736, height: 368 }, meta: { cell: 92, groups: { read: { rows: [0, 3], hold: 3 } } } };
    let strip = read;
    assets.getActionStrip = () => strip;
    const sprite = new AgentSprite({
        id: 'archive-reader', status: AgentStatus.WORKING, currentTool: 'Read',
        provider: 'claude', model: 'claude-sonnet-4-5', targetBuildingType: 'archive',
    }, { deferInitialTarget: true, assets, compositor: { spriteFor: () => sheet, stripFor: () => read.image } });
    t.after(() => sprite.releaseRenderResources());
    // Keep the real body selection, placement, annotation order and resident
    // records. Omit unrelated marks and canvas measurement in the Node fixture.
    Object.assign(sprite, {
        x: 160, y: 180, direction: 2, animState: 'idle', moving: false,
        _toolRitual: { pose: 'page', stripGroup: 'gaze', phase: 'playing', beatOrigin: 1 },
        _prepareSpriteCanvas: c => c,
        _getCellContentBounds: () => ({ minX: 20, minY: 16, maxX: 70, maxY: 86 }),
        _stableFootAnchor: () => ({ cx2: 92, maxY: 86 }),
        _stableContentWidth: () => 48,
        _layoutGroundMarks() {}, _drawNameTag() {}, _drawToolGlyphBadge() { return true; },
        _drawPatinaAndWeatherBody() {}, _drawSignatureMark() {}, _drawStanceOverlay() {},
        _drawObservationSeal() {}, _drawTurnSand() {}, _layoutClaudeHaloMark() {},
    });
    function frame(index) {
        sprite.frame = index;
        const ctx = makeRecordingCtx();
        sprite._drawAtScreenPosition(ctx, 2);
        if (sprite.gpuWorldEnabled) {
            const records = sprite.getGpuWorldRecords();
            assert.ok(!records.some(r => r.id.startsWith(RITUAL_FX_ID_PREFIX)));
            assert.equal(sprite._gpuFrameRecord.source, strip ? read.image : sheet);
            sprite.drawGpuWorldOverlay(ctx, 2);
            assert.deepEqual(ctx.calls.draws, []);
        } else {
            assert.deepEqual(ctx.calls.draws.map(d => d.img), [strip ? read.image : sheet]);
        }
        return { ...sprite.currentPoseCell(), fills: ctx.calls.fills };
    }
    for (const gpu of [false, true]) {
        sprite.setGpuWorldEnabled(gpu);
        strip = read;
        sprite.motionScale = 1;
        sprite.observation = { state: 'fresh' };
        const held = frame(0);
        assert.equal(held.group, 'read');
        assert.deepEqual(held.fills, []);
        assert.equal(frame(2).dy, held.dy, 'no independent breathing bob under a strip');
        sprite.observation = { state: 'stale' };
        assert.equal(frame(2).sy, 3 * 92);
        assert.deepEqual(frame(2).fills, []);
        sprite.observation = { state: 'fresh' };
        sprite.motionScale = 0;
        assert.equal(frame(2).sy, 3 * 92);
        assert.deepEqual(frame(2).fills, []);
        strip = null;
        assert.deepEqual(frame(0).fills.map(f => [f.w, f.h]), [[8, 4], [3, 3], [3, 3], [1, 3]]);
        sprite.motionScale = 1;
        assert.equal(frame(2).dy, frame(0).dy - 1, 'plain sheet keeps the idle bob');
        assert.deepEqual(frame(2).fills.map(f => [f.w, f.h]), [[8, 4], [3, 3], [3, 3], [1, 3]]);
        sprite.observation = { state: 'stale' };
        assert.equal(frame(2).fills.length, 5, 'static generic book when no ritual can draw');
    }
});

test('Forge warmth follows the body contact clock, governor and body alpha with no second admission', t => {
    const previous = getActiveMarkGovernor();
    t.after(() => setActiveMarkGovernor(previous));
    const { assets } = makeFakeAssets('codex');
    const sprite = new AgentSprite({ id: 'smith', provider: 'codex', status: AgentStatus.WORKING },
        { deferInitialTarget: true, assets });
    const geometry = { dx: 10, dy: 20, drawScale: 1, bounds: { minX: 20, maxX: 70, minY: 16, maxY: 86 } };
    sprite.direction = 2;
    sprite.motionScale = 1;
    sprite._toolRitual = { pose: 'hammer', stripGroup: 'strike', phase: 'playing', beatOrigin: 1 };
    sprite._poseCell = {
        source: 'strip', group: 'strike', now: 459,
        meta: { groups: { strike: { contact: { e: [40, 50] } } } },
    };
    sprite.setGpuWorldEnabled(true);
    sprite._gpuFrameRecord = { id: 'agent:smith', frameGeometry: geometry, alpha: 0.8 };
    let admissions = 0;
    let draw = true;
    setActiveMarkGovernor({ admit(_tier, x, y) {
        assert.deepEqual([x, y], [50, 70]);
        admissions++;
        return { draw, alpha: 0.5 };
    } });
    t.mock.method(Date, 'now', () => 460);
    function render(now) {
        sprite._poseCell.now = now;
        const records = sprite.getGpuWorldRecords();
        const ctx = makeRecordingCtx();
        sprite._drawToolRitualOverlay(ctx, geometry);
        assert.deepEqual(ctx.calls.draws, []);
        return { fx: records.find(r => r.id === 'ritual-fx:smith'), fills: ctx.calls.fills };
    }
    assert.deepEqual(render(459).fills, []);
    const peak = render(460);
    assert.equal(peak.fx.alpha, 0.4);
    assert.deepEqual(peak.fills.map(f => [f.x, f.y, f.alpha]), [[47, 72, 0.4], [49, 71, 0.4]]);
    draw = false;
    assert.deepEqual(render(529), { fx: undefined, fills: [] }, 'a shed peak cannot replay the previous warmth');
    draw = true;
    assert.deepEqual(render(530).fills, []);
    assert.equal(admissions, 4);
    sprite._poseCell.group = 'celebrate';
    assert.deepEqual(render(460), { fx: undefined, fills: [] }, 'verified celebration has the hands');
    sprite._poseCell.group = 'strike';
    sprite.observation = { state: 'stale' };
    assert.deepEqual(render(460), { fx: undefined, fills: [] });
    assert.equal(admissions, 4);
});

test('unknown shell rituals follow the home district used by tool placement', async t => {
    const { AgentEventStream } = await import('../../claudeville/src/presentation/character-mode/AgentEventStream.js');
    const { homeDistrictFor } = await import('../../claudeville/src/presentation/character-mode/HomeDistrict.js');
    const agent = { id: 'shell-ritual', provider: 'claude', status: 'working' };
    const stream = new AgentEventStream({});
    t.after(() => stream.dispose());
    const event = stream._toolEvent(agent, { tool: 'Bash', input: { command: 'echo xyz' } });
    assert.equal(event.reason, 'run-shell');
    assert.equal(event.building, homeDistrictFor(agent));
});
