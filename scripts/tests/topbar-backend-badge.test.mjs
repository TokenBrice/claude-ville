import assert from 'node:assert/strict';
import test from 'node:test';
import { World } from '../../claudeville/src/domain/entities/World.js';
import { eventBus } from '../../claudeville/src/domain/events/DomainEvent.js';
import { EVENTS } from '../../claudeville/src/domain/events/eventNames.js';
import { TopBar } from '../../claudeville/src/presentation/shared/TopBar.js';
import { installFolioGlobals, MiniElement } from './support/dashboard-folio-dom.mjs';

function mountBar(t) {
    const fps = new MiniElement('span');
    const note = new MiniElement('span');
    note.hidden = true;
    const nodes = new Map([['statFps', fps], ['worldBackendNote', note]]);
    let bar;
    installFolioGlobals(t, {
        Node: MiniElement,
        window: new EventTarget(),
        document: Object.assign(new EventTarget(), {
            body: new MiniElement('body'),
            getElementById: id => nodes.get(id) ?? null,
            querySelector: () => null,
            createElement: tag => new MiniElement(tag),
            createElementNS: (_, tag) => new MiniElement(tag),
        }),
    }, () => bar?.destroy());
    bar = new TopBar(new World());
    return { bar, fps, note };
}

function assertHidden(note) {
    assert.equal(note.hidden, true);
    assert.equal(note.textContent, '');
    assert.equal(note.dataset.tip, undefined);
    assert.equal(note.getAttribute('aria-label'), null);
    assert.equal(note.getAttribute('title'), null);
}

test('the backend badge explains each fallback without changing FPS or its tooltip', t => {
    const { fps, note } = mountBar(t);
    assertHidden(note);
    eventBus.emit(EVENTS.FPS_UPDATED, 60);
    const fpsTip = fps.dataset.tip;
    for (const [mode, code, label, tip] of [
        ['webgl', 'retrying', 'WEBGL2', 'WebGPU is unavailable, so the World runs on WebGL2. Retrying in the background.'],
        ['webgl', 'stopped', 'WEBGL2', 'WebGPU is unavailable, so the World runs on WebGL2. Reload to try again.'],
        ['canvas', 'canvas-crash-lock', 'CANVAS', 'The GPU process crashed, so the World runs on Canvas until you reload.'],
        ['canvas', 'retrying', 'CANVAS', 'WebGPU is unavailable, so the World runs on Canvas. Retrying in the background.'],
        ['canvas', 'stopped', 'CANVAS', 'WebGPU is unavailable, so the World runs on Canvas. Reload to try again.'],
    ]) {
        eventBus.emit(EVENTS.WORLD_BACKEND, { mode, degraded: true, code });
        assert.equal(note.hidden, false);
        assert.equal(note.textContent, label);
        assert.equal(note.dataset.tip, tip);
        assert.equal(note.getAttribute('aria-label'), tip);
        assert.equal(note.getAttribute('title'), null);
        assert.equal(fps.textContent, '60 FPS');
        assert.equal(fps.dataset.tip, fpsTip);
    }
});

test('recovery, non-degraded modes and unknown events clear the entire badge', t => {
    const { fps, note } = mountBar(t);
    eventBus.emit(EVENTS.FPS_UPDATED, null);
    for (const payload of [
        { mode: 'webgpu', degraded: false, code: null },
        { mode: 'webgl', degraded: false, code: 'retrying' },
        { mode: 'canvas', degraded: false, code: 'stopped' },
        { mode: 'webgpu', degraded: true, code: 'retrying' },
        { mode: 'webgl', degraded: true, code: 'canvas-crash-lock' },
        { mode: 'webgl', degraded: true, code: 'unknown' },
        null,
    ]) {
        eventBus.emit(EVENTS.WORLD_BACKEND, { mode: 'webgl', degraded: true, code: 'retrying' });
        note.setAttribute('title', 'stale');
        eventBus.emit(EVENTS.WORLD_BACKEND, payload);
        assertHidden(note);
        assert.equal(fps.textContent, 'FPS idle');
        assert.equal(fps.dataset.tip, 'World render loop is idle');
    }
});

test('destroy clears the badge and unsubscribes from world:backend', async t => {
    const { bar, note } = mountBar(t);
    const payload = { mode: 'canvas', degraded: true, code: 'canvas-crash-lock' };
    eventBus.emit(EVENTS.WORLD_BACKEND, payload);
    assert.equal(note.hidden, false);
    await bar.destroy();
    assert.equal(eventBus.listeners.has(EVENTS.WORLD_BACKEND), false);
    eventBus.emit(EVENTS.WORLD_BACKEND, payload);
    assertHidden(note);
});
