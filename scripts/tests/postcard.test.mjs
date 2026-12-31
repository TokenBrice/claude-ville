import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import {
    postcardCaption,
    postcardBandHeight,
    strikePostcard,
    postcardFileName,
    postcardFrame,
    withPostcardFrame,
} from '../../claudeville/src/presentation/character-mode/Postcard.js';
import { worldBackendController } from '../../claudeville/src/presentation/character-mode/WorldBackendController.js';
import { AgentSprite, drawFamiliarMotes } from '../../claudeville/src/presentation/character-mode/AgentSprite.js';
import { BuildingSprite } from '../../claudeville/src/presentation/character-mode/BuildingSprite.js';

import { layoutAttentionPlates } from '../../claudeville/src/presentation/character-mode/AttentionPlates.js';
import { AgentGpuOverlayRenderer } from '../../claudeville/src/presentation/character-mode/AgentGpuOverlayRenderer.js';
import { applyTeamGatherChoreography, releaseCouncilRingState } from '../../claudeville/src/presentation/character-mode/CouncilRing.js';
import { peakMarkSink } from '../../claudeville/src/presentation/character-mode/EffectStamps.js';
import { HarborTraffic } from '../../claudeville/src/presentation/character-mode/HarborTraffic.js';
import { prepareSemanticGround, renderWorldFrame } from '../../claudeville/src/presentation/character-mode/WorldFrameRenderer.js';
import { AgentStatus } from '../../claudeville/src/domain/value-objects/AgentStatus.js';
import { frameFixture, installFrameCanvas, recordingCanvas, RecordingContext } from './support/world-frame.mjs';

const textPaint = ctx => ctx.calls.filter(([kind]) => kind === 'fillText' || kind === 'strokeText');

// Counts cover every paint call in a symbol. Guarded includes passes omitted
// during capture and debug-only entry points. Helpers paint on behalf of callers.
const WORLD_TEXT_SITES = {
    guarded: {
        'AgentGpuOverlayRenderer.js#drawDepartedTreatment': 1,
        'AgentSprite.js#_drawThoughtHead': 3,
        'AgentSprite.js#_drawThoughtHistory': 1,
        'AgentSprite.js#_drawNamePlate': 1,
        'AgentSprite.js#_drawObservationSeal': 1,
        'AgentSprite.js#_drawTurnSand': 1,
        'AgentSprite.js#drawFamiliarMotes': 1,
        'ArrivalDeparture.js#drawChildMiniature': 1,
        'ArrivalDeparture.js#_drawCompactionRite': 1,
        'AttentionPlates.js#drawPlateText': 4,
        'AttentionPlates.js#drawTallyTab': 1,
        'BuildingPlaques.js#paintPlaque': 9,
        'BuildingSprite.js#_drawInstrumentPlate': 1,
        'BuildingSprite.js#_drawAttentionBannerBoard': 1,
        'BuildingSprite.js#_paintTaskboardChalk': 1,
        'BuildingSprite.js#_drawTaskboardPlanTabs': 2,
        'DebugOverlay.js#_drawGroundingDebug': 1,
        'ChronicleMonuments.js#_drawBanner': 1,
        'CouncilRing.js#drawGatherRollCall': 1,
        'CrowdClusterOverlay.js#drawCrowdClusterBadges': 2,
        'DebugOverlay.js#draw': 1,
        'DebugOverlay.js#drawScreen': 1,
        'DebugOverlay.js#_drawAmbientBlock': 1,
        'EffectStamps.js#drawMomentEdgePlates': 1,
        'HarborMarkPainters.js#_drawShipTierBadge': 1,
        'HarborMarkPainters.js#_drawRepoShield': 1,
        'HarborMarkPainters.js#_drawCommitPennant': 1,
        'IsometricRenderer.js#_drawAtmosphereDebug': 1,
        'SharedFileKnot.js#drawPlate': 1,
        'VillageDirectorOverlay.js#drawVillageDirectorScreen': 1,
        'WorldFrameRenderer.js#drawAmbientCaption': 2,
    },
    'postcard-safe': { 'Postcard.js#composePostcard': 1 },
    helper: {
        'HarborMarkPainters.js#_fillReadableText': 2,
        'OverlayDirtyTracker.js#paintBoundsContext': 2,
        'WorldLabelKit.js#paintOutlinedText': 2,
    },
};

const WORLD = new URL('../../claudeville/src/presentation/character-mode/', import.meta.url);
const CONTROL_FLOW = new Set(['if', 'for', 'while', 'switch', 'catch', 'with']);
const COMMENTS_AND_STRINGS = /\/\*[^]*?\*\/|\/\/[^\n]*|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|`(?:\\[^]|[^`\\])*`/g;
const TEXT_CALL = /\.\s*(?:fillText|strokeText)\s*(?:\?\.\s*)?\(/g;
const PARAMETERS = /(?:[^()]|\((?:[^()]|\([^()]*\))*\))*/.source;
const DEFINITION = new RegExp(
    /^[ \t]*(?:(?:export|default|async|static)\s+)*(?:function\s+)?([$\w]+)\s*\(/.source + PARAMETERS + /\)\s*\{/.source,
    'gm',
);

test('every World canvas text call is classified for postcard capture', () => {
    const expected = new Map();
    for (const sites of Object.values(WORLD_TEXT_SITES)) {
        for (const [key, count] of Object.entries(sites)) {
            assert.ok(!expected.has(key), `multiple classifications for ${key}`);
            expected.set(key, count);
        }
    }
    const actual = new Map();
    for (const file of readdirSync(WORLD, { recursive: true }).filter(name => name.endsWith('.js'))) {
        const source = readFileSync(new URL(file, WORLD), 'utf8');
        // shortcut: match direct canvas calls and named painters, use a JS parser if indirect calls are introduced.
        const code = source.replace(COMMENTS_AND_STRINGS, value => value.replace(/[^\n]/g, ' '));
        const calls = [...code.matchAll(TEXT_CALL)];
        if (!calls.length) continue;
        const definitions = [...code.matchAll(DEFINITION)].filter(([, name]) => !CONTROL_FLOW.has(name));
        for (const { index } of calls) {
            const owner = definitions.findLast(definition => definition.index < index)?.[1] ?? '<module>';
            const key = `${file}#${owner}`;
            actual.set(key, (actual.get(key) ?? 0) + 1);
        }
    }
    assert.deepEqual(actual, expected, 'classify each new canvas text call and remove stale entries');
});

test('a live postcard renders beacons and the scene, redraws live chrome, and exports only its caption', async t => {
    installFrameCanvas(t);
    const date = new Date(2026, 10, 19, 15, 25);
    const atmosphere = { effectiveDate: date, phase: 'dusk', weather: { type: 'clear' } };
    for (const backend of [null, 'webgl', 'webgpu']) {
        const { renderer, ctx, overlay, scene } = frameFixture({ atmosphere, backend });
        renderer.overlayCanvas = overlay.canvas;
        renderer.camera.zoom = 2;
        renderer.getSpeechDisplay = () => 'column';
        const actor = {
            x: 130, y: 110,
            agent: { id: 'private-session', name: 'Private Session', status: AgentStatus.WAITING_ON_USER },
            getSortY: () => 110,
            draw() {},
            drawThought(target) { target.fillText('Private speech'); },
        };
        renderer.agentSprites.set(actor.agent.id, actor);
        const viewport = renderer._screenViewport();
        renderer._attentionLayout = layoutAttentionPlates(overlay, {
            sprites: [actor, { ...actor, x: 1600, agent: { ...actor.agent, id: 'off-screen', status: AgentStatus.WORKING } }],
            camera: renderer.camera, viewport, now: date.getTime(), compact: false,
        });
        assert.ok(renderer._attentionLayout.beacons.length && renderer._attentionLayout.plates.length);
        assert.ok(renderer._attentionLayout.tallies.length);
        renderer.buildingRenderer.drawLabels = target => target.strokeText('Private plaque');
        const peakFrames = [];
        const lateMarks = [];
        if (backend) renderer.gpuWorld.drawLateMarks = records => {
            lateMarks.push(records.length);
            return records.length;
        };
        renderer.harborTraffic = {
            drawFinaleEffects() {},
            drawMoments(target) {
                const sink = peakMarkSink(target);
                peakFrames.push(Boolean(sink));
                sink?.(90, 70, 2, 1);
            },
            drawScreenSummary(target) { target.fillText('Private harbor summary'); },
        };
        const frames = [];
        renderer.renderNow = () => {
            overlay.calls.length = ctx.calls.length = 0;
            const painted = renderWorldFrame(renderer);
            frames.push({ held: renderer.camera.gpuLatchHeld, postcard: postcardFrame(), calls: [...ctx.calls, ...overlay.calls] });
            return painted;
        };
        const card = await strikePostcard(renderer, { save: false, trace: true, crop: '16:9' });
        assert.equal(card.ok, true);
        assert.equal(card.textCalls, 0, JSON.stringify(card.textSites));
        assert.deepEqual(card.textSites, []);
        assert.deepEqual(frames.map(frame => [frame.held, frame.postcard]), [[true, true], [true, false]]);
        assert.equal(renderer.camera.gpuLatchHeld, false);
        assert.ok(frames[0].calls.some(([kind]) => kind === (backend ? 'clearRect' : 'drawImage')));
        assert.equal(frames[0].calls.some(([kind]) => kind.endsWith('Text')), false);
        for (const label of ['Private plaque', 'Private harbor summary', 'Private speech']) {
            assert.ok(frames[1].calls.some(([kind, text]) => kind.endsWith('Text') && text === label), label);
        }
        assert.ok(frames[1].calls.some(([kind, text]) => kind.endsWith('Text') && String(text).includes('Private Session')));
        if (backend) {
            assert.deepEqual(peakFrames, [false, true], 'only the live frame arms the late peak-mark sink');
            assert.equal(lateMarks.length, 1);
            assert.ok(lateMarks[0] > scene[1].marks.length);
            assert.ok(scene[0].marks.length > 0, 'resident postcard keeps beacon marks');
            assert.ok(scene[1].marks.length > scene[0].marks.length, 'leaders and plate fills return on the live frame');
        }
        const snapshots = card.canvas.getContext().calls.filter(call => call[0] === 'drawImage');
        assert.ok(snapshots.length >= 2);
        assert.ok(snapshots.every(call => call[3].width === 0 && call[3].height === 0));
        assert.ok(renderer.canvas.width > 0 && renderer.overlayCanvas.width > 0);
        const out = textPaint(card.canvas.getContext());
        assert.deepEqual(out.map(call => call[1]), ['ClaudeVille · 19 Nov · 15:25 dusk · 1 villager']);
        assert.equal(card.canvas.width, 320);
        assert.equal(card.canvas.height, 180 + postcardBandHeight());
        assert.ok(out[0][3] >= 180, 'caption below the cropped scene');
    }
});

test('scaled scenes paint beacons and peaks on the native overlay and capture postcards at native size', async t => {
    installFrameCanvas(t);
    for (const backend of ['webgl', 'webgpu']) {
        const { renderer: r, overlay, scene } = frameFixture({ backend });
        const gpu = r.gpuWorld;
        const fx = r.fxCanvas = recordingCanvas();
        fx.style = {};
        r.overlayCanvas = overlay.canvas;
        r.worldRendererMode = backend;
        Object.assign(r.camera, { zoom: 2, motionState: () => ({ settled: true }), renderOffsetGpuX: 1, renderOffsetGpuY: 3 });
        r._fxScaleEligible = worldBackendController._fxScaleEligible;
        r._syncFxView = worldBackendController._syncFxView;
        gpu.resize = (w, h) => { gpu.width = fx.width = w; gpu.height = fx.height = h; };
        gpu.drawLateMarks = t.mock.fn(records => records.length);
        r._syncFxView(false, false, performance.now() - 200);
        r._attentionLayout = layoutAttentionPlates(overlay, {
            camera: r.camera, viewport: r._screenViewport(),
            sprites: [{ x: 140, y: 140, agent: { id: 'waiting', status: AgentStatus.WAITING_ON_USER } }],
        });
        const beacon = r._attentionLayout.beacons[0];
        r.harborTraffic = {
            drawFinaleEffects() {}, drawScreenSummary() {},
            drawMoments(target) {
                const sink = peakMarkSink(target);
                if (sink) sink(90, 70, 2, 1);
                else target.fillRect(90, 70, 2, 1);
            },
        };
        assert.equal(renderWorldFrame(r), true);
        assert.deepEqual([fx.width, fx.height, gpu.fxView.divisor], [161, 101, 2]);
        assert.equal(scene[0].marks, undefined);
        assert.equal(gpu.drawLateMarks.mock.callCount(), 0);
        assert.ok(overlay.calls.some(([op, mode, , , x, y]) =>
            op === 'drawImage' && mode === 'source-over' && x === beacon.left && y === beacon.top));
        assert.ok(overlay.calls.some(([op, , , x, y, w, h]) =>
            op === 'fillRect' && x === 90 && y === 70 && w === 2 && h === 1));
        const frames = [];
        r.renderNow = () => {
            const ok = renderWorldFrame(r);
            frames.push([postcardFrame(), r.camera.gpuLatchHeld, gpu.fxView, fx.width, fx.height]);
            return ok;
        };
        const card = await strikePostcard(r, { save: false });
        assert.equal(card.ok, true);
        assert.deepEqual(frames, [[true, true, null, 320, 200], [false, true, null, 320, 200]]);
        assert.equal(card.canvas.width, 320);
        assert.equal(r.camera.gpuLatchHeld, false);
        assert.equal(r._fxPose, null);
        assert.equal(gpu.drawLateMarks.mock.callCount(), 1);
    }
});

test('a postcard keeps the council roll call notches and skips its team name', async t => {
    installFrameCanvas(t);
    const { renderer, overlay } = frameFixture();
    renderer.overlayCanvas = overlay.canvas;
    renderer.motionScale = 0;
    const teamName = 'Loom Council';
    const memberIds = ['ada', 'bram'];
    const relationship = { teamToMembers: new Map([[teamName, memberIds]]) };
    t.after(() => releaseCouncilRingState(relationship));
    renderer.relationshipState = relationship;
    renderer.agentSprites = new Map(memberIds.map((id, i) => [id, {
        x: 120 + 12 * i, y: 110,
        agent: { id, status: AgentStatus.IDLE },
        getSortY: () => 110,
        draw() {},
    }]));
    applyTeamGatherChoreography(relationship, renderer.agentSprites);

    const frames = [];
    renderer.renderNow = () => {
        overlay.calls.length = 0;
        const painted = renderWorldFrame(renderer);
        frames.push({
            postcard: postcardFrame(),
            text: textPaint(overlay).map(([, value]) => value),
            notches: overlay.calls.filter(([kind, , , , , w, h]) => kind === 'fillRect' && w === 4 && h === 4).length,
        });
        return painted;
    };
    const card = await strikePostcard(renderer, { save: false, trace: true });
    assert.equal(card.ok, true);
    assert.equal(card.textCalls, 0, JSON.stringify(card.textSites));
    assert.deepEqual(frames.map(frame => frame.postcard), [true, false]);
    assert.equal(frames[0].notches, memberIds.length, 'the captured roll call draws one notch per villager');
    assert.deepEqual(frames[0].text, []);
    assert.ok(frames[1].text.includes(`${teamName} · 2`), 'the restored live frame prints the team name');
});

test('the retained ground redraws on the postcard and again on the next live frame', t => {
    installFrameCanvas(t);
    const { renderer } = frameFixture();
    const snapshot = { recoveries: [{ id: 'recovery', center: { x: 20, y: 30 } }] };
    const prepare = () => prepareSemanticGround(renderer, renderer._screenViewport(), snapshot, {});
    const live = prepare();
    assert.equal(live.dirty, true);
    live.ctx.fillText('private cached ink', 10, 10);
    live.finish();
    assert.equal(prepare().dirty, false);
    withPostcardFrame(() => {
        const frame = prepare();
        assert.equal(frame.dirty, true);
        frame.finish();
        assert.equal(prepare().dirty, false);
    });
    const restored = prepare();
    assert.equal(restored.dirty, true);
    restored.finish();
    assert.equal(renderer._semanticGroundRevision, 3);
    const calls = renderer._semanticGroundCanvas.getContext().calls;
    assert.deepEqual(calls.filter(([kind]) => kind === 'fillText').map(call => call[1]), ['private cached ink']);
    assert.ok(calls.findLastIndex(([kind]) => kind === 'clearRect') > calls.findIndex(([kind]) => kind === 'fillText'));
});

test('offscreen cast-offs keep their geometry without folding into a word for postcards or Theatre', () => {
    const harbor = new HarborTraffic({});
    const ctx = new RecordingContext();
    harbor._cards._castOffMomentsAll = () => [1, 2].map(() => ({ phase: { phase: 'peak' } }));
    harbor._cards._castOffPlacement = () => ({ anchor: { mode: 'edge', x: 1, y: 1 } });
    try {
        const draw = () => harbor._drawCastOffs(ctx, 2, 0);
        assert.deepEqual(draw(), { drawn: [], edges: 2, word: '2 PUSHES' });
        assert.deepEqual(withPostcardFrame(draw).result, { drawn: [], edges: 2, word: null });
        harbor._theatreMode = true;
        assert.deepEqual(draw(), { drawn: [], edges: 2, word: null });
    } finally {
        harbor.dispose();
    }
});

test('villager plaques, ages, and familiar counts never reach postcard text', t => {
    installFrameCanvas(t);
    const now = 1_800_000_000_000;
    t.mock.method(Date, 'now', () => now);
    const agent = { id: 'private', status: AgentStatus.WORKING, turnStartedAt: now - 125_000 };
    const sprite = Object.assign(Object.create(AgentSprite.prototype), {
        x: 100, y: 120, _placeX: 100, _placeY: 120, _zoom: 2,
        agent, selected: true, observation: { state: 'stale', observedAt: now - 1000 },
    });
    const departed = new AgentGpuOverlayRenderer(sprite);
    const ctx = new RecordingContext();
    const draw = () => {
        departed.drawDepartedTreatment(ctx);
        sprite._drawObservationSeal(ctx);
        sprite._drawTurnSand(ctx);
        drawFamiliarMotes(ctx, { parentSprite: sprite, childAgents: [{ id: 'a' }, { id: 'b' }], maxVisible: 1, motionScale: 0 });
    };
    draw();
    const labels = textPaint(ctx).map(([, text]) => text);
    assert.deepEqual(labels, ['DEPARTED', 'Last observed 1s ago', 'composing 2m5s', '+1']);
    ctx.calls.length = 0;
    assert.equal(withPostcardFrame(draw).textCalls, 0);
    assert.deepEqual(textPaint(ctx), []);
    assert.ok(ctx.calls.some(([kind]) => kind === 'fillRect'), 'the familiar and status geometry remains');
});

test('convoy cards reserve and print live, then leave no claim or ink on postcards and Theatre', t => {
    installFrameCanvas(t);
    const harbor = new HarborTraffic({});
    const leader = {
        id: 'lead', project: '/private/convoy', branch: 'main', status: 'departing',
        x: 160, y: 120, tailX: 150, tailY: 120, convoyLeader: true, convoy: { count: 3 },
    };
    const group = [leader, { ...leader, id: 'second', convoyLeader: false }, { ...leader, id: 'third', convoyLeader: false }];
    harbor._convoyGroups.set('fleet', group.map(payload => ({ payload })));
    const ctx = new RecordingContext();
    const draw = () => {
        harbor.beginPlateFrame();
        harbor._drawReleaseConvoyPlate(ctx, leader, 1);
        return harbor._convoyPlates.size;
    };
    try {
        assert.equal(draw(), 1);
        assert.deepEqual(textPaint(ctx).map(([, text]) => text), ['convoy → origin/main · 3']);
        ctx.calls.length = 0;
        assert.equal(withPostcardFrame(draw).result, 0);
        assert.deepEqual(ctx.calls, []);
        harbor.setTheatreMode(true);
        assert.equal(draw(), 0);
        assert.deepEqual(ctx.calls, []);
    } finally {
        harbor.dispose();
    }
});

test('withPostcardFrame raises the flag and drops and counts every 2D text call', () => {
    const calls = [];
    class FakeContext {
        fillText(text) { calls.push(text); }
        strokeText(text) { calls.push(text); }
    }
    const previous = globalThis.CanvasRenderingContext2D;
    globalThis.CanvasRenderingContext2D = FakeContext;
    try {
        const ctx = new FakeContext();
        const { result, textCalls, textSites } = withPostcardFrame(() => {
            assert.equal(postcardFrame(), true);
            ctx.fillText('repo/secret-project');
            ctx.strokeText('claude-opus');
            return 'drawn';
        }, { trace: true });
        assert.equal(result, 'drawn');
        assert.equal(textCalls, 2);
        assert.equal(textSites.length, 2);
        assert.deepEqual(calls, [], 'no text reached the context');
        assert.equal(postcardFrame(), false);
        ctx.fillText('after');
        assert.deepEqual(calls, ['after'], 'the context is restored');
        assert.throws(() => withPostcardFrame(() => { throw new Error('boom'); }), /boom/);
        assert.equal(postcardFrame(), false, 'a throwing frame still lowers the flag');
        ctx.fillText('again');
        assert.deepEqual(calls, ['after', 'again']);
    } finally {
        globalThis.CanvasRenderingContext2D = previous;
    }
});

test('the caption and file name read the village clock, not a person', () => {
    const date = new Date(2026, 10, 19, 15, 25);
    assert.equal(postcardCaption({ date, phase: 'dusk', villagers: 10 }), 'ClaudeVille · 19 Nov · 15:25 dusk · 10 villagers');
    assert.equal(postcardCaption({ date, phase: null, villagers: 1 }), 'ClaudeVille · 19 Nov · 15:25 · 1 villager');
    assert.equal(postcardCaption({ villagers: 0 }), 'ClaudeVille · 0 villagers');
    assert.equal(postcardFileName(date), 'claudeville-2026-11-19-1525.png');
});

// Cached text reaches a frame through drawImage, past the text guard: each
// sensitive raster is warmed on a live frame, then a postcard frame must not
// blit it.
function fakeContext() {
    return {
        font: '', textAlign: 'left', textBaseline: 'alphabetic', shadowColor: '', fillStyle: '',
        save() {}, restore() {}, translate() {}, scale() {}, setTransform() {}, fillRect() {}, fillText() {},
        getTransform: () => ({ a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 }),
        measureText: text => ({ width: String(text).length * 6, actualBoundingBoxAscent: 8, actualBoundingBoxDescent: 2 }),
    };
}

test('a postcard frame never blits a warmed name stamp (T2 plate or T4 name)', () => {
    const blits = [];
    const sprite = Object.assign(Object.create(AgentSprite.prototype), {
        agent: { name: 'secret-project-agent', status: 'working' },
        _zoom: 2, _placeX: 10, _placeY: 20, overlaySlot: 0, labelAlpha: 1,
        isArrivalPending: () => false,
        identityLabelTopPx: () => 4,
        _drawOverlayStamp: (ctx, identity) => blits.push(String(identity).split('|')[0]),
    });
    const ctx = fakeContext();
    for (const selected of [true, false]) {
        sprite.selected = selected;
        blits.length = 0;
        sprite._drawNameTag(ctx);
        assert.deepEqual(blits, [selected ? 'plate' : 'name'], 'the live frame warms the stamp');
        blits.length = 0;
        withPostcardFrame(() => sprite._drawNameTag(ctx));
        assert.deepEqual(blits, [], 'the postcard frame blits no name stamp');
    }
});

// A canvas whose "pixels" are the text painted into it: clearRect over the
// whole canvas wipes it, drawImage copies the source's ink into the target.
class InkCanvas {
    constructor(width = 1, height = 1) {
        this.width = width;
        this.height = height;
        this.ink = [];
    }

    getContext() {
        const canvas = this;
        return Object.assign(fakeContext(), {
            fillText: text => canvas.ink.push(String(text)),
            clearRect: (x, y, w, h) => {
                if (x <= 0 && y <= 0 && x + w >= canvas.width && y + h >= canvas.height) canvas.ink = [];
            },
            drawImage: source => canvas.ink.push(...(source?.ink || [])),
            canvas,
        });
    }
}

test('a postcard frame never blits the warmed taskboard chalk (the pixels drawn, not the key)', () => {
    const previous = globalThis.OffscreenCanvas;
    globalThis.OffscreenCanvas = InkCanvas;
    try {
        const board = Object.assign(Object.create(BuildingSprite.prototype), {
            _zoom: 1,
            _taskboardBoard: () => ({ agent: { id: 'a' } }),
            _taskboardViewFor: () => ({ title: 'secret-repo · fix login', rows: [] }),
            // The chalk itself: the view's words into the real slate raster.
            _paintTaskboardChalk: (slateCtx, origin, view) => slateCtx.fillText(view.title, 0, 0),
        });
        const localPoint = () => ({ x: 0, y: 0 });
        const live = new InkCanvas(400, 300);
        board._drawTaskboardBoard(live.getContext('2d'), localPoint);
        assert.ok(live.ink.some(text => text.includes('secret-repo')), 'the live frame warms the slate raster with chalk and blits it');
        const postcard = new InkCanvas(400, 300);
        withPostcardFrame(() => board._drawTaskboardBoard(postcard.getContext('2d'), localPoint));
        assert.ok(board._taskboardSlateRaster?.canvas, 'the postcard frame blits the slate raster');
        assert.deepEqual(postcard.ink, [], 'the postcard blit carries no chalk');
        const after = new InkCanvas(400, 300);
        board._drawTaskboardBoard(after.getContext('2d'), localPoint);
        assert.ok(after.ink.some(text => text.includes('secret-repo')), 'the next live frame writes its chalk again');
    } finally {
        globalThis.OffscreenCanvas = previous;
    }
});
