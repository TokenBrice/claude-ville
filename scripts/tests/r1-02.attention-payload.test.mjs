import test from 'node:test';
import assert from 'node:assert/strict';

import { AttentionService } from '../../claudeville/src/application/AttentionService.js';
import { eventBus } from '../../claudeville/src/domain/events/DomainEvent.js';

class FakeNotification {
    static permission = 'granted';
    static instances = [];

    constructor(title, options) {
        this.title = title;
        this.options = options;
        this.closeCalls = 0;
        FakeNotification.instances.push(this);
    }

    close() {
        this.closeCalls++;
        this.onclose?.();
    }
}

function hiddenDocument() {
    return {
        visibilityState: 'hidden',
        querySelector() { return null; },
    };
}

test('attention:raised carries enriched context and keeps legacy fields', () => {
    const now = Date.now();
    const oldest = {
        id: 'agent-oldest',
        name: 'Oldest',
        status: 'waiting_on_user',
        waitReason: 'approval',
        awaitingSince: now - 120_000,
    };
    const newer = {
        id: 'agent-newer',
        name: 'Newer',
        status: 'waiting_on_user',
        waitReason: 'question',
        awaitingSince: now - 30_000,
    };
    const errored = {
        id: 'agent-error',
        name: 'Error',
        status: 'errored',
        awaitingSince: null,
    };
    const world = {
        agents: new Map([
            [oldest.id, oldest],
            [newer.id, newer],
            [errored.id, errored],
        ]),
    };
    const raised = [];
    const legacy = [];
    const onRaised = payload => raised.push(payload);
    const onLegacy = ({ agentId, status, label }) => legacy.push({ agentId, status, label });
    eventBus.on('attention:raised', onRaised);
    eventBus.on('attention:raised', onLegacy);
    const service = new AttentionService(world);

    try {
        service.refresh();
    } finally {
        eventBus.off('attention:raised', onRaised);
        eventBus.off('attention:raised', onLegacy);
        service.destroy();
    }

    assert.equal(raised.length, 3);
    assert.equal(legacy.length, 3);
    for (const payload of raised) {
        assert.ok(payload.agent);
        assert.equal(payload.agentId, payload.agent.id);
        assert.equal(payload.reason, payload.agent.waitReason || payload.agent.status);
        assert.equal(payload.waitingCount, 3);
        assert.ok(payload.oldestWaitMs >= 120_000);
        assert.ok(payload.oldestWaitMs < 121_000);
    }
    assert.deepEqual(
        new Set(legacy.map(({ agentId }) => agentId)),
        new Set([oldest.id, newer.id, errored.id]),
    );
    const oldestLegacy = legacy.find(({ agentId }) => agentId === oldest.id);
    assert.equal(oldestLegacy.status, oldest.status);
    assert.equal(oldestLegacy.label, 'is waiting for approval');
});

test('desktop notification click focuses and selects the current agent', () => {
    FakeNotification.instances = [];
    const waiting = {
        id: 'agent-click',
        name: 'Click',
        status: 'waiting_on_user',
    };
    const current = { ...waiting, name: 'Current Click' };
    const world = { agents: new Map([[waiting.id, current]]) };
    let focusCalls = 0;
    const service = new AttentionService(world, {
        window: { focus: () => { focusCalls++; } },
        document: hiddenDocument(),
        NotificationClass: FakeNotification,
    });
    service.desktopAlerts = true;
    let selected = null;
    const onSelected = agent => { selected = agent; };
    eventBus.on('agent:selected', onSelected);

    try {
        service._notify(waiting, 'is waiting for you');
        const notification = FakeNotification.instances.at(-1);
        notification.onclick();
    } finally {
        eventBus.off('agent:selected', onSelected);
        service.destroy();
    }

    assert.equal(focusCalls, 1);
    assert.strictEqual(selected, current);
});

test('a summary drops resolved waits and only records a successful desktop delivery', t => {
    const waiting = id => ({ id, status: 'waiting_on_user', awaitingSince: 60_000, waitReason: 'approval' });
    const world = { agents: new Map([['gone', waiting('gone')]]) };
    let fail = false;
    class Notification extends FakeNotification {
        constructor(...args) {
            if (fail) throw new Error('unavailable');
            super(...args);
        }
    }
    const service = new AttentionService(world, {
        now: () => 180_000, document: hiddenDocument(), NotificationClass: Notification,
        localStorage: { getItem: () => '1' },
    });
    t.after(() => service.destroy());
    service.refresh();
    world.agents = new Map(['b', 'c'].map(id => [id, waiting(id)]));
    fail = true;
    service.refresh();
    assert.equal(service._announcedBefore(world.agents.get('b')), false);
    fail = false;
    service.refresh();
    assert.equal(service._announcedBefore(world.agents.get('b')), true);
    assert.equal(service._desktopSummary.note.title, '2 agents need you');
    assert.equal(service._desktopSummary.note.options.body, 'oldest 2 min');
});

test('hidden-tab OS notification awaits bounded audio wake: failed wake uses silent: false, successful wake keeps silent: true', async (t) => {
    const { AmbientAudioController } = await import('../../claudeville/src/presentation/shared/AmbientAudioController.js');
    const { SignalDirector } = await import('../../claudeville/src/presentation/shared/audio/SignalDirector.js');
    const { CueGovernor } = await import('../../claudeville/src/presentation/shared/audio/CueGovernor.js');

    for (const wakeResult of [false, true]) {
        FakeNotification.instances = [];
        let resolveWake;
        const wakePromise = new Promise((resolve) => { resolveWake = resolve; });
        const waiting = {
            id: `agent-wake-${wakeResult}`,
            name: 'WakeTest',
            status: 'waiting_on_user',
            waitReason: 'approval',
            awaitingSince: 60_000,
        };
        const world = { agents: new Map([[waiting.id, waiting]]) };
        const service = new AttentionService(world, {
            now: () => 120_000,
            document: hiddenDocument(),
            NotificationClass: FakeNotification,
            localStorage: { getItem: () => '1' },
        });

        // Build a minimal hidden audio controller wired through the real SignalDirector
        // and ATTENTION_RAISED listener so wake coordination is tested end-to-end.
        const controller = Object.create(AmbientAudioController.prototype);
        const governor = new CueGovernor();
        const engine = {
            now: () => 10,
            idleResumeFailed: false,
            wake: () => wakePromise,
            endWake: async () => false,
            suspend: async () => {},
        };
        const signals = new SignalDirector({
            engine,
            world,
            cues: { kit: { play: () => true, lastLevel: null }, governor },
        });
        signals.setHidden(true);
        signals.setCuesEnabled(true);
        Object.assign(controller, {
            _destroyed: false,
            _visibilityGeneration: 1,
            _hiddenSummonsPending: new Set(),
            _pendingWakes: new Map(),
            _suspendTimer: null,
            _wakeToken: 0,
            _wakeHoldUntil: 0,
            _wakeCount: 0,
            _windowBlurred: false,
            _pageAway: false,
            _otherSpeaker: false,
            _quietActive: false,
            _resumeFailed: false,
            _bellRings: null,
            _gestureSeen: true,
            hushedUntil: 0,
            volumeStep: 6,
            available: true,
            enabled: true,
            mode: 'signals',
            engine,
            directors: { signals },
            cues: { kit: { lastLevel: null }, governor },
            _speaker: { owns: () => true },
            _openLadderWait() {},
            _captureEntryTrim() {},
        });
        signals.setHiddenSummonsHandler(payload => controller._handleHiddenSummons(payload));
        const onRaised = payload => controller._handleAttentionRaised(payload);
        eventBus.on('attention:raised', onRaised);

        try {
            // Before wake failure, bell state claims the village rings (the race trigger).
            controller._emitBellState();
            assert.equal(service._villageRings, true);

            service.refresh();
            // Notification waits for the bounded wake outcome instead of firing silent synchronously.
            assert.equal(FakeNotification.instances.length, 0);

            resolveWake(wakeResult);
            await new Promise(resolve => setImmediate(resolve));

            assert.equal(FakeNotification.instances.length, 1);
            assert.equal(
                FakeNotification.instances[0].options.silent,
                wakeResult,
                wakeResult ? 'successful wake keeps OS notification silent' : 'failed hidden wake must produce audible OS notification',
            );
            assert.equal(service._announcedBefore(waiting), true);
        } finally {
            eventBus.off('attention:raised', onRaised);
            signals.destroy();
            governor.destroy();
            service.destroy();
        }
    }
});
