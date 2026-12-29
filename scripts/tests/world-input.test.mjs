import test from 'node:test';
import assert from 'node:assert/strict';
import { Camera } from '../../claudeville/src/presentation/character-mode/Camera.js';
import { IsometricRenderer } from '../../claudeville/src/presentation/character-mode/IsometricRenderer.js';
import { worldInput } from '../../claudeville/src/presentation/character-mode/WorldInput.js';
import { attentionAgentAt } from '../../claudeville/src/presentation/character-mode/AttentionPlates.js';
import { AttentionService, DESKTOP_ANNOUNCED_KEY } from '../../claudeville/src/application/AttentionService.js';
import { eventBus } from '../../claudeville/src/domain/events/DomainEvent.js';
import { EVENTS } from '../../claudeville/src/domain/events/eventNames.js';

function cameraHarness() {
    const canvas = {
        style: {},
        getBoundingClientRect: () => ({ left: 0, top: 0, width: 800, height: 600 }),
    };
    const camera = new Camera(canvas);
    const mouse = (clientX, clientY) => ({ button: 0, clientX, clientY, preventDefault() {} });
    const click = (target = canvas, pointerType = 'mouse') => {
        const event = {
            target, pointerType,
            preventDefault() {},
            stopImmediatePropagation() { this.stopped = true; },
        };
        camera._onTouchClick(event);
        return Boolean(event.stopped);
    };
    const press = (x, y) => { camera._onWindowPointerDown(); camera._onMouseDown(mouse(x, y)); };
    const drag = (x, y) => camera._onMouseMove(mouse(x, y));
    const release = () => camera._onMouseUp();
    return { camera, canvas, click, press, drag, release };
}

test('the click that ends a mouse drag is swallowed once; a click without a drag passes', () => {
    const h = cameraHarness();
    h.press(100, 100); h.drag(104, 103); h.release();
    assert.equal(h.click(), false, 'inside the slop it is a click');
    h.press(100, 100); h.drag(180, 100); h.drag(240, 100); h.release();
    assert.equal(h.click(), true, 'the drag-ending click does nothing');
    assert.equal(h.click(), false, 'and only that one');
});

test('a drag released outside the canvas leaves no mark behind', () => {
    const h = cameraHarness();
    h.press(100, 100); h.drag(180, 100); h.drag(900, 100); h.release();
    h.camera._onWindowPointerDown(); // a touch or pen tap: no mouse events precede its click
    assert.equal(h.click(h.canvas, 'touch'), false);
    h.press(100, 100); h.drag(180, 100); h.drag(900, 100); h.release();
    assert.equal(h.click({}), false, 'chrome is never swallowed');
    assert.equal(h.click(), false);
});

test('purely sideways scrolling leaves the zoom alone and still stops browser navigation', () => {
    const { camera } = cameraHarness();
    camera.zoom = 2;
    const epoch = camera.inputEpoch;
    let prevented = false;
    camera._onWheel({ deltaX: 120, deltaY: 0, clientX: 400, clientY: 300, preventDefault() { prevented = true; } });
    assert.equal(camera.zoom, 2);
    assert.equal(camera._zoomAnimation, null);
    assert.equal(camera.inputEpoch, epoch);
    assert.equal(prevented, true);
});

test('arrow keys stay with the sidebar, panel and popovers; a clicked tab or dock button still pans', t => {
    const original = globalThis.document;
    t.after(() => { globalThis.document = original; });
    const canvas = {};
    const buttonIn = home => ({ closest: selector => selector.split(', ').includes(home) || null });
    globalThis.document = { body: {}, documentElement: {}, getElementById: () => null };
    const renderer = Object.create(IsometricRenderer.prototype);
    renderer.canvas = canvas;
    renderer.camera = { x: 0, y: 0, zoom: 1, stopFollow() {} };
    let prevented = 0;
    const press = element => renderer._handleCameraKeyboardCommand({ code: 'ArrowDown', preventDefault() { prevented++; } }, element);
    for (const home of ['#sidebar', '#activityPanel', '[popover]']) press(buttonIn(home));
    assert.deepEqual([renderer.camera.y, prevented], [0, 0]);
    press(globalThis.document.body);
    assert.deepEqual([renderer.camera.y, prevented], [-90, 1]);
    press(buttonIn('#topbar'));
    press(buttonIn('#worldDock'));
    assert.deepEqual([renderer.camera.y, prevented], [-270, 3], 'WORLD, FREE and AUTO keep focus after a click');
});

// The real click listeners over one plate (0..100 × 0..20) for `ada`; any
// other point is bare ground, which clears the selection.
function clickHarness(t) {
    const original = globalThis.window;
    t.after(() => { globalThis.window = original; });
    globalThis.window = { addEventListener() {} };
    const listeners = [];
    const canvas = {
        addEventListener: (type, fn, options) => { if (type === 'click') listeners.push({ fn, capture: options === true }); },
        getBoundingClientRect: () => ({ left: 0, top: 0, width: 800, height: 600 }),
    };
    const renderer = Object.create(IsometricRenderer.prototype);
    const sprite = id => [id, { agent: { id } }];
    const selected = [];
    Object.assign(renderer, {
        canvas,
        agentSprites: new Map([sprite('ada'), sprite('bo')]),
        gateTransits: new Map(),
        camera: {
            capturePose() {},
            followAgent(sprite) { this.followTarget = sprite; },
            stopFollow() { this.followTarget = null; },
            screenToWorld: (x, y) => ({ x, y }),
        },
        selectedAgent: null,
        onAgentSelect: agent => selected.push(agent?.id ?? null),
        _attentionLayout: { plates: [{ rect: { left: 0, top: 0, right: 100, bottom: 20 }, ids: ['ada'] }], beacons: [] },
        _invalidateIdleFrame() {}, _forwardTaskboardCandidates() {}, _closeFleetCard() {}, _closeQuotaLedgerCard() {},
        _handleClick() { renderer.selectAgentById(null); renderer.onAgentSelect(null); },
    });
    worldInput._bindWorldInput.call(renderer, canvas);
    listeners.sort((a, b) => b.capture - a.capture);
    const click = (x, y, detail = 1) => {
        let stopped = false;
        const event = { clientX: x, clientY: y, detail, pointerType: 'mouse', stopImmediatePropagation() { stopped = true; } };
        for (const { fn } of listeners) if (!stopped) fn(event);
        return renderer.selectedAgent?.id ?? null;
    };
    return { renderer, selected, click };
}

test('reselecting a villager after panning resumes follow without echoing the selection', async t => {
    const { App } = await import('../../claudeville/src/presentation/App.js');
    const { renderer, selected } = clickHarness(t);
    const { camera } = cameraHarness();
    renderer.camera = camera;
    const sprite = renderer.agentSprites.get('ada');
    const follow = t.mock.method(camera, 'followAgent');
    const app = Object.assign(Object.create(App.prototype), { renderer, _eventUnsubscribers: [] });
    app._bindAgentFollow();
    t.after(() => app._eventUnsubscribers.forEach(off => off()));
    const select = () => eventBus.emit('agent:selected', sprite.agent);
    select();
    const pose = renderer._inspectionPose;
    select();
    assert.equal(follow.mock.callCount(), 1, 'already following');
    camera.setPanKey('ArrowLeft', true);
    camera.setPanKey('ArrowLeft', false);
    assert.equal(camera.followTarget, null);
    select();
    assert.equal(camera.followTarget, sprite);
    assert.equal(follow.mock.callCount(), 2);
    assert.equal(renderer._inspectionPose, pose);
    assert.deepEqual(selected, []);
});

test('the second click of a double click on a plate is swallowed wherever it lands', t => {
    const { click, selected } = clickHarness(t);
    assert.equal(click(10, 10), 'ada');
    assert.equal(click(400, 300, 2), 'ada', 'the plate moved away under the pointer');
    assert.equal(click(400, 300, 3), 'ada');
    assert.deepEqual(selected, ['ada'], 'selected once');
    assert.equal(click(400, 300), null, 'a new click on the ground clears as usual');
    click(10, 10);
    click(400, 300);
    assert.equal(click(10, 10, 2), 'ada', 'only a double click that began on a plate is swallowed');
});

test('a click on the plate of an agent walking out, or just gone, leaves the selection alone', t => {
    const { renderer, click, selected } = clickHarness(t);
    renderer.selectAgentById('bo');
    renderer.gateTransits.set('ada', { type: 'departure' });
    assert.equal(click(10, 10), 'bo');
    renderer.gateTransits.clear();
    renderer.agentSprites.delete('ada');
    assert.equal(click(10, 10), 'bo');
    assert.deepEqual(selected, []);
});

test('a plate answers for its longest-waiting member, a beacon for its own agent', () => {
    const layout = {
        plates: [{ rect: { left: 0, top: 0, right: 100, bottom: 20 }, ids: ['zed', 'ada'], key: 'ada\0zed' }],
        beacons: [{ id: 'ada', left: 40, top: 40, right: 58, bottom: 58 }],
    };
    assert.equal(attentionAgentAt(layout, 10, 10), 'zed', 'member order is oldest first, not id order');
    assert.equal(attentionAgentAt(layout, 50, 50), 'ada');
    assert.equal(attentionAgentAt(layout, 300, 300), null);
    assert.equal(attentionAgentAt({ ...layout, theatre: true }, 10, 10), null, 'Theatre draws no plates');
});

function attentionHarness({ session = new Map(), agents = [], visibility = 'visible' } = {}) {
    const world = { agents: new Map(agents.map(agent => [agent.id, agent])) };
    const toasts = [];
    const notes = [];
    const raised = [];
    class Note {
        static permission = 'granted';
        constructor(title) { notes.push(title); }
        close() {}
    }
    const doc = { title: '', visibilityState: visibility, querySelector: () => null };
    const service = new AttentionService(world, {
        document: doc,
        NotificationClass: Note,
        sessionStorage: { getItem: key => session.get(key) ?? null, setItem: (key, value) => session.set(key, value) },
        toast: { show: text => toasts.push(text) },
    });
    service.desktopAlerts = true;
    const off = eventBus.on(EVENTS.ATTENTION_RAISED, payload => raised.push(payload.label));
    const set = extra => {
        world.agents.set('ada', { id: 'ada', name: 'Ada', ...extra });
        service.refresh();
    };
    return { service, doc, session, toasts, notes, raised, set, done: () => { off(); service.destroy(); } };
}

test('an errored agent raises attention again when it then needs approval, once per wait', () => {
    const h = attentionHarness({ visibility: 'hidden' });
    h.set({ status: 'errored' });
    const approval = { status: 'waiting_on_user', waitReason: 'approval', awaitingSince: 5000 };
    h.set(approval);
    h.set(approval);
    assert.deepEqual(h.raised, ['hit an error', 'is waiting for approval']);
    assert.deepEqual(h.toasts, ['Ada hit an error', 'Ada is waiting for approval']);
    assert.deepEqual(h.notes, ['Ada hit an error'], 'no more desktop alerts than before');
    assert.match(h.session.get(DESKTOP_ANNOUNCED_KEY), /ada\|waiting\|5000/);
    h.done();
    // The reload: the wait was announced, so no desktop alert comes back.
    const reload = attentionHarness({ session: h.session, visibility: 'hidden' });
    reload.set(approval);
    assert.deepEqual(reload.notes, []);
    reload.done();
    // Two other waits beside it: one summary, never a single alert and then its summary.
    const others = ['bo', 'cy'].map(id => ({ id, name: id, status: 'waiting_on_user', awaitingSince: 6000 }));
    const crowded = attentionHarness({ session: h.session, visibility: 'hidden', agents: others });
    crowded.set(approval);
    assert.deepEqual(crowded.notes, ['2 agents need you']);
    crowded.done();
});

test('a press freezes drift in place and preserves inspection until a real pan', t => {
    const { renderer } = clickHarness(t);
    const { camera, press, release } = cameraHarness();
    renderer.camera = camera;
    camera._clampToBounds = () => {};
    camera.x = 8;
    camera._idleDrift = { baseX: 0, baseY: 0 };
    const restored = [];
    camera.restorePose = pose => restored.push(pose);
    press(50, 50);
    release();
    assert.equal(camera.x, 8);
    assert.equal(camera._idleDrift, null);
    renderer.selectAgentById('ada');
    const pose = renderer._inspectionPose;
    press(100, 200);
    release();
    renderer.selectAgentById(null);
    assert.deepEqual(restored, [pose]);
    camera.setPanKey('ArrowRight', true);
    const x = camera.x;
    camera.update(25);
    assert.equal(camera.x, x - 15 / camera.zoom);
    camera._onTouchBlur();
    assert.equal(camera._panKeys.size, 0);
});

test('wheel accumulates notches but groups trackpad pixels, and a drag owns the camera until blur', () => {
    const { camera, press, drag } = cameraHarness();
    camera.zoomSteps = [1, 2, 3];
    camera.zoom = 1;
    const wheel = deltaY => camera._onWheel({ deltaY, clientX: 200, clientY: 150, preventDefault() {} });
    for (let i = 0; i < 19; i++) wheel(-2);
    assert.equal(camera._zoomAnimation.toZoom, 2);
    wheel(-100);
    assert.equal(camera._zoomAnimation.toZoom, 3);
    wheel(100);
    assert.equal(camera._zoomAnimation.toZoom, 2);
    press(50, 50);
    drag(100, 100);
    wheel(-100);
    camera.followAgent({ x: 2, y: 4 });
    assert.equal(camera.followTarget, null);
    assert.equal(camera._zoomAnimation, null);
    camera._onTouchBlur();
    assert.equal(camera.dragging, false);
});

test('an attention hit suppresses scenery and points at the same agent as a click', t => {
    const { renderer, click } = clickHarness(t);
    renderer.canvas = { style: {} };
    renderer._hoverPoint = { x: 8, y: 8 };
    renderer._worldHoverInfo = () => assert.fail('lore behind attention');
    renderer._sampleHoverPlate();
    assert.equal(renderer.canvas.style.cursor, 'pointer');
    assert.equal(click(8, 8), 'ada');
});

test('ambient wakeup and frame profiling have separate storage', t => {
    t.mock.method(globalThis, 'setTimeout', () => 17);
    const profile = {};
    const renderer = {
        running: true, frameId: null, _worldModeActive: true, _frameFailureStats: {},
        _frameTimer: profile, _ambientTick: () => true,
        _framePacing: { lastRenderMs: performance.now(), refreshMs: 8, carryMs: 0 },
    };
    IsometricRenderer.prototype._startLoop.call(renderer);
    assert.equal(renderer._frameSleepTimer, 17);
    assert.equal(renderer._frameTimer, profile);
});

test('body Tab leaves the keyboard focus order alone', t => {
    const original = globalThis.document;
    t.after(() => { globalThis.document = original; });
    globalThis.document = { body: {}, documentElement: {} };
    const renderer = Object.assign(Object.create(IsometricRenderer.prototype), {
        canvas: {}, _cycleAgentSelection: () => assert.fail('Tab trapped'),
    });
    renderer._handleCameraKeyboardCommand({ code: 'Tab' }, document.body);
});

test('clicks reset user idle time but only a manual camera move cancels inspection return', t => {
    const { renderer } = clickHarness(t);
    const { camera, press, release } = cameraHarness();
    renderer.camera = camera;
    const now = 50_000;
    t.mock.method(performance, 'now', () => now);
    const restore = t.mock.method(camera, 'restorePose', () => true);
    renderer.selectAgentById('ada');
    press(30, 30);
    release();
    assert.equal(camera.getUserIdleMs(now), 0);
    renderer.selectAgentById(null);
    assert.equal(restore.mock.callCount(), 1);
    renderer.selectAgentById('bo');
    camera.setPanKey('ArrowLeft', true);
    camera.setPanKey('ArrowLeft', false);
    renderer.selectAgentById(null);
    assert.equal(restore.mock.callCount(), 1, 'a pan in the same clock tick still cancels return');
});

test('interrupting a follow zoom with arrow keys or drag settles on the zoom ladder', () => {
    for (const gesture of ['arrow', 'drag', 'stop']) {
        const { camera, press, drag, release } = cameraHarness();
        camera._presented = true;
        camera.zoomSteps = [1, 2, 3];
        camera.zoom = 1;
        camera.tierZoom = () => 2;
        camera.followAgent({ x: 100, y: 120 });
        camera.update(80);
        assert.ok(camera.zoom > 1 && camera.zoom < 2);
        const resting = camera.resolveRestingZoom(camera.zoom);
        if (gesture === 'stop') {
            camera.stopFollow();
        } else if (gesture === 'arrow') {
            camera.setPanKey('ArrowLeft', true);
            camera.setPanKey('ArrowLeft', false);
        } else {
            press(20, 30);
            drag(80, 30);
            release();
        }
        camera.update(500);
        assert.equal(camera.followTarget, null);
        assert.equal(camera._snapZoom, null);
        assert.equal(camera.zoom, resting, gesture);
    }
});

test('the focusable World canvas lets Tab and Shift+Tab out at either end of the agent list', t => {
    const { renderer, selected } = clickHarness(t);
    const original = globalThis.document;
    t.after(() => { globalThis.document = original; });
    globalThis.document = { body: {}, documentElement: {}, activeElement: renderer.canvas };
    assert.equal(renderer.canvas.tabIndex, 0);
    const tab = shiftKey => {
        let prevented = false;
        renderer._worldModeActive = true;
        renderer._handleWorldKeyboardCommand({ code: 'Tab', shiftKey, preventDefault() { prevented = true; } });
        return prevented;
    };
    assert.equal(tab(false), true);
    assert.equal(tab(false), true);
    assert.equal(tab(false), false);
    assert.equal(tab(true), true);
    assert.equal(tab(true), false);
    assert.deepEqual(selected, ['ada', 'bo', 'ada']);
});

test('Tab skips fading sprites and a selection echo does not restart follow', t => {
    const { renderer } = clickHarness(t);
    renderer.agentSprites.get('ada')._archiveAnim = {};
    renderer.selectAgentById('ada');
    assert.equal(renderer.selectedAgent, null);
    const follow = t.mock.method(renderer.camera, 'followAgent');
    assert.ok(renderer._cycleAgentSelection(1));
    assert.equal(renderer.selectedAgent.id, 'bo');
    renderer.selectAgentById('bo');
    assert.equal(follow.mock.callCount(), 1);
});
