import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { eventBus } from '../../claudeville/src/domain/events/DomainEvent.js';
import { DASHBOARD_LOCATE_IN_WORLD_EVENT } from '../../claudeville/src/presentation/dashboard-mode/DashboardRenderer.js';
import { TAPESTRY_BANDS, TAPESTRY_HEIGHT, TAPESTRY_WIDTH } from '../../claudeville/src/presentation/shared/ChronicleTapestry.js';
import { installFrameCanvas, recordingCanvas } from './support/world-frame.mjs';
import { installFolioGlobals, MiniElement } from './support/dashboard-folio-dom.mjs';
import { IsometricRenderer } from '../../claudeville/src/presentation/character-mode/IsometricRenderer.js';
import { attentionAgentAt, attentionKeyAt, layoutAttentionPlates } from '../../claudeville/src/presentation/character-mode/AttentionPlates.js';
import { InspectionGlass } from '../../claudeville/src/presentation/character-mode/InspectionGlass.js';
import { overlaySlotPlanner } from '../../claudeville/src/presentation/character-mode/OverlaySlotPlanner.js';
import { writeGlassSetting } from '../../claudeville/src/presentation/shared/DisplaySettings.js';
import { CouncilRibbon } from '../../claudeville/src/presentation/character-mode/CouncilRibbon.js';
import { drawQuillPip, resolveSpeechDisplay, scribeSpeaker, usesScribeLine } from '../../claudeville/src/presentation/character-mode/ThoughtColumn.js';
import { ambientCaptionLayout, paintSpeechLayer } from '../../claudeville/src/presentation/character-mode/WorldFrameRenderer.js';
import { withPostcardFrame } from '../../claudeville/src/presentation/character-mode/Postcard.js';
import { publishReservedBox, getReservedRect } from '../../claudeville/src/presentation/shared/ReservedRects.js';
import { resetPersistedSettings, readPersistedSettings } from '../../claudeville/src/presentation/shared/TopBar.js';
import { writeSignageMode } from '../../claudeville/src/presentation/shared/DisplaySettings.js';

const source = path => readFileSync(new URL('../../claudeville/' + path, import.meta.url), 'utf8');
const html = source('index.html');

function surface(t) {
    const topbar = new EventTarget();
    topbar.getBoundingClientRect = () => ({ height: 48 });
    const root = { dataset: {} };
    const fakeWindow = new EventTarget();
    fakeWindow.location = new URL('http://localhost/');
    installFolioGlobals(t, {
        window: fakeWindow,
        document: { documentElement: root, getElementById: id => id === 'topbar' ? topbar : null },
    });
    const renderer = Object.assign(Object.create(IsometricRenderer.prototype), {
        camera: {}, _worldModeActive: true, motionScale: 0,
        inspectionGlass: new InspectionGlass(), councilRibbon: new CouncilRibbon(),
        agentSprites: new Map(), _stopLoop() {}, _suspendWorldModeResources() {},
    });
    t.after(() => {
        renderer._endTheatreTransition?.();
        clearTimeout(renderer._whisperTimer);
        renderer.councilRibbon.clear();
    });
    return renderer;
}

function press(renderer, code, extra = {}) {
    const event = { code, key: code, preventDefault() { this.defaultPrevented = true; }, ...extra };
    renderer._handleWorldKeyboardCommand(event);
    return Boolean(event.defaultPrevented);
}

test('momentary READ, persistent lock and physical Glass keys honour focus, repeats, modifiers and postcard capture', t => {
    const r = surface(t);
    assert.ok(press(r, 'KeyB'));
    assert.ok(r.getReadMode());
    r._releaseWorldKeys({ code: 'KeyB' });
    assert.equal(r.getReadMode(), false);
    assert.ok(press(r, 'KeyB', { shiftKey: true }));
    assert.equal(press(r, 'KeyB', { shiftKey: true, repeat: true }), false);
    r._releaseWorldKeys();
    assert.ok(r.getReadMode());
    assert.equal(withPostcardFrame(() => r.getReadMode()).result, false);
    press(r, 'KeyB', { shiftKey: true });
    assert.equal(r.getReadMode(), false);
    for (const code of ['KeyH', 'KeyB', 'KeyC', 'KeyG', 'KeyP']) {
        assert.equal(press(r, code, { altKey: true }), false);
        assert.equal(press(r, code, { target: { tagName: 'INPUT' }, shiftKey: true }), false);
    }
    assert.equal(press(r, 'KeyL'), false);
    r.inspectionGlass.onPointerMove(20, 32);
    assert.equal(press(r, 'KeyG'), false);
    r.inspectionGlass.setEnabled(true);
    assert.ok(press(r, 'KeyG'));
    assert.deepEqual(r.inspectionGlass.center, { x: 20, y: 32 });
    r._releaseWorldKeys({ code: 'KeyG' });
    assert.equal(r.inspectionGlass.active, false);
    press(r, 'KeyG');
    r._releaseWorldKeys();
    assert.equal(r.inspectionGlass.active, false);
    press(r, 'KeyB', { shiftKey: true });
    r.setWorldModeActive(false);
    assert.equal(r.getReadMode(), false);
    assert.equal(press(r, 'KeyH'), false);
});

test('Inspection Glass magnifies without a renderer cutaway controller', t => {
    const r = surface(t);
    assert.equal(r._updateGlassCutaway, undefined);
    assert.equal(r._cutawayContext, undefined);
});

test('Theatre clicks and hover follow the visible Glass twin until the lens moves or closes', t => {
    const r = surface(t);
    r.canvas = Object.assign(new EventTarget(), {
        style: {}, getBoundingClientRect: () => ({ left: 45, top: 72 }),
    });
    r.camera.worldToScreen = r.camera.screenToWorld = (x, y) => ({ x, y });
    r.gateTransits = new Map();
    r.agentSprites.set('ada', {
        x: 400, y: 300, hitTest: () => false,
        agent: { id: 'ada', name: 'Ada', status: 'waiting_on_user', statusSince: 1000 },
    });
    const selected = [];
    r.selectAgentById = id => selected.push(id);
    r.inspectionGlass.setEnabled(true);
    r.inspectionGlass.onPointerMove(470, 250);
    press(r, 'KeyG');
    r._attentionLayout = layoutAttentionPlates({ measureText: text => ({ width: text.length * 7 }) }, {
        sprites: r.agentSprites.values(), camera: r.camera, viewport: { width: 800, height: 600 },
        now: 46000, theatreMode: true, glassScreen: { cx: 470, cy: 250 },
    });
    const rect = r._attentionLayout.plates[0].glass.rect;
    const y = rect.top + 2;
    function probe(x, hit) {
        r._hoverPoint = { x, y };
        r._sampleHoverPlate();
        assert.equal(r.canvas.style.cursor, hit ? 'pointer' : 'grab');
        let stopped = false;
        r._onAttentionClick({ clientX: x + 45, clientY: y + 72, detail: 1, stopImmediatePropagation() { stopped = true; } });
        assert.equal(stopped, hit);
        assert.deepEqual(selected.splice(0), hit ? ['ada'] : []);
    }
    r._bindWorldInput(r.canvas);
    try {
        probe(400, true);
        probe(rect.left + 1, false);
        // Input can arrive before the next layout replaces the previous twin.
        r.inspectionGlass.onPointerMove(650, 250);
        probe(400, false);
        r.inspectionGlass.onPointerMove(470, 250);
        r._releaseWorldKeys({ code: 'KeyG' });
        probe(400, false);
    } finally {
        r._unbindWorldInput();
    }
});

test('closing Inspection Glass clears hover over a wider twin so compact chips do not stay stuck expanded', t => {
    const r = surface(t);
    const sprite = {
        x: 400, y: 300, gpuWorldEnabled: true,
        agent: { id: 'ada', name: 'Ada Lovelace', status: 'waiting_on_user', statusSince: 1000 },
    };
    const offscreen = {
        x: -200, y: 300, gpuWorldEnabled: true,
        agent: { id: 'edge', name: 'Edge Scout', status: 'waiting_on_user', statusSince: 1000 },
    };
    Object.assign(r, overlaySlotPlanner, {
        overlayCtx: { font: '', measureText: text => ({ width: text.length * 7 }) },
        camera: { zoom: 1, worldToScreen: (x, y) => ({ x, y }), screenToWorld: (x, y) => ({ x, y }) },
        agentSprites: new Map([['ada', sprite], ['edge', offscreen]]),
        // Flanking plaques leave room for the compact chip above the beacon,
        // forcing the resting plate to stay compact unless hovered or widened.
        buildingRenderer: {
            plaqueWorldRects: [
                { left: 260, top: 150, right: 375, bottom: 260 },
                { left: 425, top: 150, right: 540, bottom: 260 },
            ],
        },
        _screenViewport: () => ({ width: 800, height: 600 }),
        _agentVisibleOnScreen: sp => sp === sprite,
        _reconcileChronicleBanners: () => null,
        markGovernor: { reserve() {} },
        getSpeechDisplay: () => 'bubbles',
        _overlayNameRects: [], _overlayRegionCounts: new Map(),
        _overlayNameGrid: overlaySlotPlanner._createRectGrid(),
        _overlayPrioritizedSprites: [], _overlayBubbleSprites: [],
        _attentionWorldRects: [], _agentLabelHitRects: [],
    });

    // Frame 0 (Glass closed): compact resting chip.
    r._assignAgentOverlaySlots([sprite], 1);
    const resting = r._attentionLayout.plates.find(p => p.ids[0] === 'ada');
    assert.equal(resting.compact, true);
    assert.equal(resting.glass ?? null, null);

    // Frame 1: open Glass over the chip so the wider twin paints while pointer rests in its wing (outside the chip).
    const wingX = resting.rect.right + 16;
    const wingY = resting.rect.top + 4;
    r.inspectionGlass.setEnabled(true);
    r.inspectionGlass.onPointerMove(wingX, wingY);
    press(r, 'KeyG');
    r._hoverPoint = { x: wingX, y: wingY };
    r._assignAgentOverlaySlots([sprite], 1);
    const withGlass = r._attentionLayout;
    const plate = withGlass.plates.find(p => p.ids[0] === 'ada');
    assert.equal(plate.compact, true);
    assert.ok(plate.glass && plate.glass.rect.right > wingX && wingX > plate.rect.right, 'pointer is inside the wider Glass twin but outside the compact chip');
    assert.equal(attentionKeyAt(withGlass, wingX, wingY, r.inspectionGlass), plate.key);
    assert.equal(attentionAgentAt(withGlass, wingX, wingY, r.inspectionGlass), 'ada');
    // Non-side twins include their 3-row notch strip inside the visible lens.
    const notchY = plate.glass.rect.bottom + 2;
    assert.equal(attentionKeyAt(withGlass, wingX, notchY, r.inspectionGlass), plate.key);
    assert.equal(attentionKeyAt(withGlass, wingX, plate.glass.rect.bottom + 3, r.inspectionGlass), null);
    // Side edge twins have no bottom notch strip.
    const edgePlate = withGlass.plates.find(p => p.ids[0] === 'edge');
    const edgeGlass = new InspectionGlass({ enabled: true });
    const edgeCenterX = (edgePlate.rect.left + edgePlate.rect.right) / 2;
    const edgeCenterY = (edgePlate.rect.top + edgePlate.rect.bottom) / 2;
    edgeGlass.onPointerMove(edgeCenterX, edgeCenterY);
    edgeGlass.onKeyDown('KeyG');
    const edgeLayout = layoutAttentionPlates(r.overlayCtx, {
        sprites: [offscreen], camera: r.camera, viewport: { width: 800, height: 600 },
        now: 46000, theatreMode: true, glassScreen: { cx: edgeCenterX, cy: edgeCenterY },
    });
    const edgeTwin = edgeLayout.plates[0].glass;
    assert.ok(edgeTwin?.side, 'off-frame plate produces a side Glass twin');
    assert.equal(attentionKeyAt(edgeLayout, edgeTwin.rect.right - 2, edgeTwin.rect.bottom - 1, edgeGlass), edgeLayout.plates[0].key);
    assert.equal(attentionKeyAt(edgeLayout, edgeTwin.rect.right - 2, edgeTwin.rect.bottom, edgeGlass), null);

    // Close Glass before the next layout pass: stale twin must not hit or keep the chip expanded.
    r._releaseWorldKeys({ code: 'KeyG' });
    assert.equal(r.inspectionGlass.isActive(), false);
    assert.equal(attentionKeyAt(withGlass, wingX, wingY, r.inspectionGlass), null);
    assert.equal(attentionKeyAt(withGlass, wingX, notchY, r.inspectionGlass), null);
    r._assignAgentOverlaySlots([sprite], 1);
    const afterClose = r._attentionLayout.plates.find(p => p.ids[0] === 'ada');
    assert.equal(afterClose.compact, true, 'compact chip stays compact after Glass closes');
    assert.equal(afterClose.glass ?? null, null);
    r._assignAgentOverlaySlots([sprite], 1);
    assert.equal(r._attentionLayout.plates.find(p => p.ids[0] === 'ada').compact, true);
});

test('wall display boot, stepped Theatre entry, reduced-motion exit, and mode change cleanup', async t => {
    const r = surface(t);
    const { App } = await import('../../claudeville/src/presentation/App.js');
    const url = Object.getOwnPropertyDescriptor(globalThis, 'location');
    Object.defineProperty(globalThis, 'location', { configurable: true, value: { search: '?theatre=1' } });
    t.after(() => url ? Object.defineProperty(globalThis, 'location', url) : delete globalThis.location);
    press(r, 'KeyB', { shiftKey: true });
    r.motionScale = 1;
    await App.prototype._mountWorldTools.call({ renderer: r }, r);
    const root = document.documentElement.dataset;
    assert.equal(root.cvTheatre, 'leaving');
    assert.equal(r.getReadMode(), false);
    await new Promise(resolve => setTimeout(resolve, 155));
    assert.equal(root.cvTheatre, 'settled');
    press(r, 'KeyH');
    assert.equal(root.cvTheatre, 'returning');
    await new Promise(resolve => setTimeout(resolve, 155));
    assert.equal(root.cvTheatre, undefined);
    r.motionScale = 0;
    press(r, 'KeyH');
    assert.equal(root.cvTheatre, 'settled');
    r.setWorldModeActive(false);
    assert.equal(root.cvTheatre, undefined);
});

test('Escape clears only the first active surface, from sidebar capture through Theatre', async t => {
    const r = surface(t);
    const { App } = await import('../../claudeville/src/presentation/App.js');
    const parent = { id: 'lead' };
    const child = { id: 'child', parentSessionId: 'lead' };
    const grandchild = { id: 'grandchild', rootSessionId: 'lead' };
    for (const a of [parent, child, grandchild, { id: 'gone', parentSessionId: 'lead', isDeparted: true }]) r.agentSprites.set(a.id, { agent: a });
    press(r, 'KeyC');
    assert.equal(r.focusedSquadIds, null);
    press(r, 'KeyH');
    r.selectedAgent = child;
    press(r, 'KeyC');
    assert.deepEqual([...r.focusedSquadIds], ['lead', 'child', 'grandchild']);
    press(r, 'KeyC');
    assert.equal(r.focusedSquadIds, null);
    press(r, 'KeyC');
    press(r, 'KeyB', { shiftKey: true });
    let opened = false, strikes = 0;
    r.togglePostcardStudio = () => { opened = !opened; };
    r.postcardStudio = { isOpen: () => opened, close() { opened = false; } };
    r.strikePostcard = () => strikes++;
    press(r, 'KeyP');
    press(r, 'KeyP', { shiftKey: true });
    assert.equal(strikes, 1);
    assert.ok(opened);
    let filter = true;
    const app = { renderer: r, sidebar: { clearFilter() { const had = filter; filter = false; return had; } } };
    App.prototype._bindGlobalKeyboardNavigation.call(app);
    const esc = () => {
        const event = Object.assign(new Event('keydown', { cancelable: true }), { key: 'Escape', code: 'Escape' });
        app._onGlobalKeydown(event);
        if (!event.defaultPrevented) r._handleWorldKeyboardCommand(event);
    };
    esc();
    assert.ok(!filter && opened);
    esc();
    assert.ok(!opened && r.focusedSquadIds);
    esc();
    assert.ok(!r.focusedSquadIds && r.getReadMode());
    esc();
    assert.ok(!r.getReadMode() && r.selectedAgent);
    r.camera.stopFollow = () => {};
    esc();
    assert.ok(!r.selectedAgent && r.theatreMode);
    esc();
    assert.equal(r.theatreMode, false);
});

test('Signage and The Glass round-trip and reset with the other operator preferences', () => {
    const entries = new Map();
    const store = { getItem: k => entries.get(k), setItem: (k, v) => entries.set(k, v) };
    assert.equal(writeSignageMode('invalid', store), 'compact');
    writeSignageMode('motifs', store);
    writeGlassSetting('on', store);
    assert.equal(entries.get('claudeville.world.signage'), 'motifs');
    assert.equal(entries.get('claudeville.world.glass'), 'on');
    const settings = readPersistedSettings(store);
    assert.equal(settings.signage, 'motifs');
    assert.equal(settings.glass, 'on');
    const reset = resetPersistedSettings(store);
    assert.equal(reset.signage, 'compact');
    assert.equal(reset.glass, 'off');
});

test('overview speaks once with a three-dot pip, below higher captions and above the stacked scrubber and ribbon', t => {
    const draws = [];
    const ctx = { save() {}, restore() {}, translate() {}, scale() {}, measureText: s => ({ width: s.length * 7 }),
        fillRect: (...rect) => draws.push(rect) };
    const sprite = { x: 100, bubbleSlot: 0, bubbleBaseY: 80, _statusThread: [{ text: 'Reading the plans' }],
        thoughtRepoAccent: () => '#654123', drawThought: () => draws.push('column') };
    const renderer = { _overlayBubbleOrder: [sprite], getReadMode: () => false, camera: {} };
    assert.ok(usesScribeLine(1.5, false, false));
    renderer._scribeSpeaker = scribeSpeaker(renderer._overlayBubbleOrder);
    drawQuillPip(ctx, renderer._scribeSpeaker, 2);
    assert.equal(draws.length, 3);
    assert.ok(draws.every(r => r[2] === 2 && r[3] === 2));
    const view = { width: 230, height: 220 };
    const scrub = { left: 20, right: 210, top: 172, bottom: 220 };
    publishReservedBox('retold-scrubber', scrub);
    const ribbon = new CouncilRibbon();
    t.after(() => { ribbon.clear(); publishReservedBox('retold-scrubber', null); });
    ribbon.setSquad({ lead: { id: 'l' }, children: [{ id: 'c' }] });
    ribbon.layout(view, { reservedBottomRect: getReservedRect('retold-scrubber') });
    const box = getReservedRect('council-ribbon');
    assert.equal(box.bottom, scrub.top - 4);
    const caption = ambientCaptionLayout(ctx, renderer, view);
    assert.equal(caption.text, 'Reading the plans');
    assert.equal(caption.chip, '#654123');
    assert.equal(caption.style.eyebrow, 'SPOKEN');
    assert.ok(caption.rect.bottom <= box.top - 4);
    for (const kind of ['parade', 'return-banner', 'biography-banner']) {
        assert.equal(ambientCaptionLayout(ctx, renderer, view, { releaseParade: { kind, label: 'Chapter' } }).text, 'Chapter');
    }
    assert.equal(ambientCaptionLayout(ctx, renderer, view, { incidentChapter: { kind: 'failed-push', caption: 'Incident' } }).text, 'Incident');
    assert.equal(usesScribeLine(1.6, false, false), false);
    assert.equal(usesScribeLine(2, false, true), true);
    assert.equal(usesScribeLine(1, true, false), false);
    assert.deepEqual(resolveSpeechDisplay(2, false, true, 'bubbles'), {
        drawBubbles: false, useScribe: true, drawPip: true, overviewCompact: false,
    });
    assert.deepEqual(resolveSpeechDisplay(1, true, false, 'spoken'), {
        drawBubbles: true, useScribe: false, drawPip: false, overviewCompact: false,
    });
    // Both mode snapshots the SPOKEN line with speaker attribution before drawThought clears _statusThread.
    const bothDraws = [];
    const bothSprite = {
        agent: { id: 'a1', name: 'Atlas' },
        x: 100, bubbleSlot: 0, bubbleBaseY: 80,
        _statusThread: [{ text: 'Checking forge' }],
        thoughtRepoAccent: () => '#654123',
        drawThought(_c, _z, phase) {
            bothDraws.push(phase);
            if (phase === 2) this._statusThread = null;
        },
    };
    const bothRenderer = {
        _overlayBubbleOrder: [bothSprite],
        getReadMode: () => false,
        getSpeechDisplay: () => 'both',
        camera: {},
    };
    paintSpeechLayer(ctx, bothRenderer, [bothSprite], { zoom: 1, restZoom: 1, theatreMode: false });
    assert.equal(bothSprite._statusThread, null);
    assert.deepEqual(bothDraws, [1, 2]);
    const bothCaption = ambientCaptionLayout(ctx, bothRenderer, { width: 640, height: 320 });
    assert.equal(bothCaption.text, 'Atlas · Checking forge');
    assert.equal(bothCaption.style.eyebrow, 'SPOKEN');
});

test('the shell boots Strip without changing the requested renderer, and wires its own sound control', () => {
    const script = html.match(/<script>([^]*?)<\/script>/)[1];
    for (const pathname of ['/', '/strip', '/strip/']) {
        const dataset = {}, manifest = { href: 'manifest.webmanifest' };
        runInNewContext(script, { location: { pathname, search: '?renderer=webgpu' },
            document: { documentElement: { dataset }, querySelector: () => manifest } });
        assert.equal(dataset.cvProfile, pathname === '/' ? undefined : 'strip');
        assert.equal(manifest.href, pathname === '/' ? 'manifest.webmanifest' : 'strip.webmanifest');
    }
    assert.match(html, /id="stripRail" hidden/);
    assert.ok(html.indexOf('href="css/strip.css"') > html.indexOf('href="css/mobile.css"'));
    const bar = source('src/presentation/shared/TopBar.js');
    assert.match(bar, /if \(!this\.stripProfile\) this\._scheduleAudioRoute\(\)/);
    assert.match(bar, /on\('stripSound', \(\) => this\._toggleSound\(\)\)/);
});

test('the Chronicle panel exports the cropped postcard and villagers in a dated tapestry PNG', async t => {
    t.mock.timers.enable({ apis: ['Date'], now: new Date(2026, 10, 19, 12).getTime() });
    installFrameCanvas(t);
    const fakeWindow = new EventTarget();
    fakeWindow.location = new URL('http://localhost/');
    installFolioGlobals(t, { window: fakeWindow });
    const { App } = await import('../../claudeville/src/presentation/App.js');
    const noon = new Date(2026, 10, 19, 12).getTime();
    t.mock.method(Date, 'now', () => noon);
    const postcard = recordingCanvas(320, 204);
    const villagers = ['Atlas', 'Bram'].map(name => ({
        agent: { id: name.toLowerCase(), name },
        _poseCell: { canvas: recordingCanvas(64, 64) },
    }));
    const downloads = [];
    const canvases = [];
    document.createElement = tag => {
        if (tag === 'a') return { click() { downloads.push(this.download); } };
        assert.equal(tag, 'canvas');
        const canvas = recordingCanvas();
        canvas.toBlob = (callback, mime) => {
            assert.equal(mime, 'image/png');
            callback(new Blob([], { type: mime }));
        };
        canvases.push(canvas);
        return canvas;
    };
    const calls = [];
    const app = Object.assign(Object.create(App.prototype), {
        _ensureStylesheet: async () => {},
        world: { agents: new Map() },
        modeManager: { getCurrentMode: () => 'character' },
        renderer: {
            agentSprites: new Map(villagers.map(sprite => [sprite.agent.id, sprite])),
            async strikePostcard(options) {
                calls.push(options);
                return { ok: true, canvas: postcard };
            },
        },
    });
    await app._openChroniclePanel();
    const events = villagers.map(({ agent }, index) => ({
        kind: 'arrived', agentId: agent.id, agentName: agent.name,
        ts: new Date(2026, 10, 19, 10 + index).getTime(),
    }));
    await app.chroniclePanel.onExportTapestry({ dateKey: '2026-11-19', events });
    assert.deepEqual(calls, [{ save: false, crop: '16:9' }]);
    assert.deepEqual(downloads, ['claudeville-chronicle-2026-11-19.png']);
    const [diorama, tapestry] = canvases;
    assert.equal(diorama.height, 180, 'the postcard caption is cropped out');
    assert.ok(diorama.getContext().calls.some(call => call[0] === 'drawImage' && call[3] === postcard));
    assert.deepEqual([tapestry.width, tapestry.height], [TAPESTRY_WIDTH, TAPESTRY_HEIGHT]);
    const slot = TAPESTRY_BANDS.diorama;
    assert.ok(tapestry.getContext().calls.some(call => call[0] === 'drawImage' && call[3] === diorama && call[10] === slot.width));
    const band = TAPESTRY_BANDS.cast;
    const castDraws = tapestry.getContext().calls.filter(call => call[0] === 'drawImage'
        && call[9] >= band.y && call[9] + call[11] <= band.y + band.height);
    assert.deepEqual(castDraws.map(call => call[3]), villagers.map(sprite => sprite._poseCell.canvas), 'both recorded villagers appear in the cast band');
    Object.defineProperty(app.renderer, 'agentSprites', {
        get() { assert.fail('past exports must not read live sprite poses, even for a matching ID'); },
    });
    const liveResolver = app._loomMiniatureResolver;
    const resolver = t.mock.method(app, '_getLoomMiniatureResolver');
    const pastEvents = events.map(event => ({ ...event, ts: event.ts - 86_400_000 }));
    app.assets = { get: () => null };
    const liveLookups = t.mock.method(app.world.agents, 'get');
    await app.chroniclePanel.onExportTapestry({ dateKey: '2026-11-18', events: pastEvents, resolveMiniature: liveResolver });
    const historicalResolver = resolver.mock.calls[0].result;
    historicalResolver({ agentId: 'atlas' });
    assert.equal(liveLookups.mock.callCount(), 0, 'the historical Loom does not borrow present-day identity fields');
    assert.equal(app._loomMiniatureResolver, liveResolver);
    assert.equal(calls.length, 1, 'a past day never captures the live World');
    assert.equal(downloads.at(-1), 'claudeville-chronicle-2026-11-18.png');
});

test('Retold passes the presentation solar clock to the recorded-day loader', () => {
    const app = source('src/presentation/App.js');
    assert.match(app, /import \{ solarDayFor \} from '\.\.\/domain\/services\/SolarClock\.js'/);
    assert.match(app, /loadChronicleScenario\(params\.get\('retold'\), solarDayFor\)/);
});

async function mountRetold(t) {
    const body = new MiniElement('body');
    const frame = new MiniElement();
    body.append(frame);
    const location = new URL('http://localhost/?retold=2026-11-18');
    const doc = {
        body, activeElement: body,
        getElementById: id => id === 'characterMode' ? frame : null,
        createElement: tag => new MiniElement(tag), querySelector: () => null,
    };
    installFolioGlobals(t, { document: doc, Node: MiniElement, window: Object.assign(new EventTarget(), { location }), location });
    const { App } = await import('../../claudeville/src/presentation/App.js');
    const renderer = { _worldModeActive: true, canvas: new MiniElement('canvas') };
    const app = Object.assign(Object.create(App.prototype), {
        renderer, retoldDay: { dateKey: '2026-11-18' }, agentSimulator: { replayClock: { elapsed: 50, duration: 100 } },
        _ensureStylesheet: async () => {},
    });
    await app._mountWorldTools(renderer);
    const scrubber = renderer.retoldScrubber;
    t.after(() => scrubber.destroy());
    return { app, renderer, scrubber, doc, body };
}

test('Retold resets Harbor in place exactly once before replaying a backward seek', async t => {
    const { app, renderer, scrubber } = await mountRetold(t);
    assert.match(source('src/presentation/App.js'), /onRewind: \(\) => this\.renderer\?\.harborTraffic\?\.reset\?\.\(\)/);
    const calls = [];
    const harbor = { reset: () => calls.push('reset') };
    renderer.harborTraffic = harbor;
    renderer._invalidateIdleFrame = () => {};
    renderer._harborPendingSignature = 'future';
    renderer._harborFailedPushState = { hasFailedPush: true };
    Object.assign(app.agentSimulator, {
        stop() { calls.push('stop'); },
        start() {
            this.replayClock.elapsed = 0;
            app.renderer.harborTraffic.reset();
            calls.push('start');
        },
        advanceReplay(dt) { this.replayClock.elapsed += dt; calls.push(dt); },
    });
    scrubber.seekToProgress(0.25);
    scrubber.seekToProgress(0.75);
    assert.deepEqual(calls, ['stop', 'reset', 'start', 25, 50]);
    assert.equal(renderer.harborTraffic, harbor);
    assert.equal(renderer._harborPendingSignature, '');
    assert.equal(renderer._harborFailedPushState, null);
});

test('Retold Space toggles on the active World and playhead, leaving buttons and modals alone', async t => {
    const { app, renderer, scrubber, doc, body } = await mountRetold(t);
    const play = t.mock.method(scrubber, 'togglePlay');
    const space = (target = doc.activeElement) => scrubber._handleKeyDown({ code: 'Space', key: ' ', target });
    for (const control of [scrubber._playButton, new MiniElement('input')]) {
        doc.activeElement = control;
        space();
        doc.activeElement = body;
        space(control);
    }
    doc.activeElement = scrubber._handleEl;
    app.modal = { isOpen: () => true };
    space();
    assert.equal(play.mock.callCount(), 0);
    app.modal = null;
    space();
    assert.equal(play.mock.callCount(), 1, 'Space on the playhead toggles once');
    doc.activeElement = body;
    space();
    doc.activeElement = renderer.canvas;
    space();
    assert.equal(play.mock.callCount(), 3);
});

test('Dashboard Locate in World requests one frame of the chosen agent after resuming the World', async t => {
    installFrameCanvas(t);
    const pending = new Map();
    let nextRaf = 0;
    installFolioGlobals(t, {
        window: new EventTarget(),
        requestAnimationFrame: callback => { pending.set(++nextRaf, callback); return nextRaf; },
        cancelAnimationFrame: id => pending.delete(id),
    });
    document.getElementById = () => null;
    document.querySelector = () => null;
    document.addEventListener = document.removeEventListener = () => {};
    const { App } = await import('../../claudeville/src/presentation/App.js');
    const actor = { id: 'village-actor', name: 'Atlas' };
    const calls = [];
    let resume;
    const app = Object.assign(Object.create(App.prototype), {
        _ensureStylesheet: async () => {},
        _eventUnsubscribers: [],
        world: { agents: new Map([[actor.id, actor]]) },
        modeManager: { switchMode: mode => calls.push(mode) },
        renderer: {
            _worldModeActive: true,
            _worldResumePromise: new Promise(resolve => { resume = resolve; }),
            frameWorldAgent: id => calls.push(id),
        },
    });
    try {
        assert.equal(await app._loadDashboard(), true);
        app.dashboardRenderer._locateInWorld(actor);
        assert.equal(pending.size, 1, 'the callback schedules one camera frame');
        assert.deepEqual(calls.splice(0), ['character']);
        const result = [...pending.values()][0]();
        assert.deepEqual(calls, []);
        resume();
        await result;
        assert.deepEqual(calls.splice(0), [actor.id]);
        pending.clear();
        eventBus.emit(DASHBOARD_LOCATE_IN_WORLD_EVENT, { agentId: actor.id });
        assert.equal(pending.size, 0, 'the notification must not repeat the callback');
        assert.deepEqual(calls, []);
    } finally {
        app.dashboardRenderer?.destroy();
        app._stopDashboardObservers();
        for (const off of app._eventUnsubscribers) off();
    }
});
