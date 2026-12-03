import test from 'node:test';
import assert from 'node:assert/strict';

import { SignalDirector } from '../../claudeville/src/presentation/shared/audio/SignalDirector.js';
import { CueGovernor } from '../../claudeville/src/presentation/shared/audio/CueGovernor.js';
import { CueKit } from '../../claudeville/src/presentation/shared/audio/cues/CueKit.js';
import { cueNoteCount } from '../../claudeville/src/presentation/shared/audio/CueScore.js';
import { eventBus } from '../../claudeville/src/domain/events/DomainEvent.js';

class FakeNode {
    constructor() {
        this.connections = [];
    }

    connect(node) {
        this.connections.push(node);
        return node;
    }

    disconnect() {}
}

function fakeAudioKit() {
    const voices = [];
    const param = value => ({
        value,
        setValueAtTime() {},
        linearRampToValueAtTime() {},
        exponentialRampToValueAtTime() {},
        setTargetAtTime() {},
    });
    const context = {
        createBiquadFilter() {
            const node = new FakeNode();
            node.frequency = param(0);
            node.Q = param(0);
            node.gain = param(0);
            return node;
        },
        createOscillator() {
            const node = new FakeNode();
            node.frequency = param(0);
            node.start = () => {};
            node.stop = () => {};
            return node;
        },
        createGain() {
            const node = new FakeNode();
            node.gain = param(1);
            return node;
        },
    };
    const engine = {
        context,
        started: true,
        now: () => 0,
        bedLoudness: () => null,
        duck: () => ({ cancel() {} }),
        connectVoice(node, options) {
            voices.push({ node, level: node.gain.value, ...options });
            return { output: new FakeNode(), dispose() {} };
        },
    };
    const governor = new CueGovernor({ maxPerMinute: 6, minSpacingMs: 0 });
    return { kit: new CueKit(engine, governor), voices };
}

function captureDirectorCalls(world = null) {
    const engine = { context: null, started: false };
    const governor = new CueGovernor();
    const director = new SignalDirector({
        engine,
        world,
        cues: { kit: new CueKit(engine, governor), governor },
    });
    const calls = [];
    director.cueKit.play = (kind, payload) => {
        calls.push({ kind, payload });
        return true;
    };
    return { director, calls };
}

test('a retired arrival does not create a positioned voice at any distance', () => {
    for (const screenX of [0, 0.5]) {
        const { kit, voices } = fakeAudioKit();
        kit.play('arrival', { spot: { screenX }, provider: 'claude' });
        assert.equal(voices.length, 0);
        kit.governor.destroy();
    }
});

test('signal cues stay close and dry: no distance gain or low-pass, |pan| ≤ 0.3, air ≤ 0.12', () => {
    const off = fakeAudioKit();
    off.kit.play('distress', { spot: { screenX: 4, screenY: 3 }, provider: 'codex' });
    const centre = fakeAudioKit();
    centre.kit.play('summons', { provider: 'gemini' });

    const [d] = off.voices;
    const [s] = centre.voices;
    assert.equal(d.pan, 0.3);
    assert.equal(d.lowpassHz, null);
    assert.ok(d.air <= 0.12);
    assert.equal(s.pan, 0);
    assert.ok(s.air <= 0.12);
});

test('link loss sounds from the island with its fixed send', () => {
    const bell = fakeAudioKit();
    bell.kit.play('linkLost', { spot: { screenX: 0 } });
    const [link] = bell.voices;
    assert.equal(link.pan, 0);
    assert.equal(link.air, 0.2);
});

test('SignalDirector threads live cue position and provider, then places Dashboard cues on the island map', () => {
    const world = {
        agents: new Map([
            ['left-agent', {
                id: 'left-agent',
                provider: 'codex',
                position: { tileX: 2, tileY: 28 },
                lastKnownBuildingType: 'harbor',
            }],
            ['nowhere-agent', { id: 'nowhere-agent', provider: 'claude' }],
        ]),
    };
    const { director, calls } = captureDirectorCalls(world);
    try {
        director.cue('distress', { agentId: 'left-agent', screenX: 0.12 });
        assert.equal(calls[0].kind, 'distress');
        assert.deepEqual(calls[0].payload.spot, { screenX: 0.12, viewportW: 1, viewportH: 1 });
        assert.equal(calls[0].payload.provider, 'codex');

        eventBus.emit('mode:changed', 'dashboard');
        eventBus.emit('attention:raised', {
            agentId: 'left-agent',
            agent: { id: 'left-agent', provider: 'codex', screenX: 0.04, status: 'waiting_on_user' },
        });
        assert.equal(calls[1].kind, 'summons');
        // Dashboard has no camera: the agent's building, never its old screen X.
        assert.deepEqual(calls[1].payload.spot, { building: 'harbor' });

        eventBus.emit('attention:raised', { agentId: 'nowhere-agent' });
        assert.equal(calls[2].payload.spot, null);
    } finally {
        director.destroy();
    }
});

test('tile position is a graceful World-mode placement fallback', () => {
    const world = {
        agents: new Map([
            ['left-agent', {
                id: 'left-agent',
                provider: 'gemini',
                position: { tileX: 1, tileY: 30 },
            }],
        ]),
    };
    const { director, calls } = captureDirectorCalls(world);
    try {
        eventBus.emit('attention:raised', { agentId: 'left-agent' });
        assert.ok(calls[0].payload.spot.screenX < 0.5);
    } finally {
        director.destroy();
    }
});

test('council score note count follows team size', () => {
    const noteCount = teamSize => {
        const { kit, voices } = fakeAudioKit();
        const teamName = `team-${teamSize}`;
        kit.play('council', { teamName, teamSize });
        assert.equal(voices.length, 0);
        kit.governor.destroy();
        return cueNoteCount('council', teamName);
    };
    assert.deepEqual([1, 3, 5, 9].map(noteCount), [2, 3, 5, 5]);
});

test('team:gather forwards its member count without changing governor limits', () => {
    const { director, calls } = captureDirectorCalls();
    try {
        eventBus.emit('team:gather', { teamName: 'alpha', members: ['a', 'b', 'c', 'd'] });
        assert.equal(calls[0].kind, 'council');
        assert.equal(calls[0].payload.teamSize, 4);
        assert.equal(director.governor.maxPerMinute, 6);
        assert.equal(director.governor.minSpacingMs, 4000);
    } finally {
        director.destroy();
    }
});
