// High-N and long-gap behaviour of the audio path: transition memory follows
// the roster well past 256 agents, and the Town band skips a long gap instead
// of compiling it.

import test from 'node:test';
import assert from 'node:assert/strict';

import { OutcomeTracker } from '../../claudeville/src/application/OutcomeSignals.js';
import { eventBus } from '../../claudeville/src/domain/events/DomainEvent.js';
import { World } from '../../claudeville/src/domain/entities/World.js';
import { TerminalPresence } from '../../claudeville/src/presentation/shared/audio/TerminalPresence.js';
import { MusicClock } from '../../claudeville/src/presentation/shared/audio/MusicClock.js';
import { setRngSeed } from '../../claudeville/src/presentation/shared/audio/Rng.js';
import { Sequencer } from '../../claudeville/src/presentation/shared/audio/music/Sequencer.js';

const NOW = 10_000_000;
const CEILING = 2_048;
const ids = (n, prefix = 'agent') => Array.from({ length: n }, (_, i) => `${prefix}-${i}`);

const working = id => ({ id, status: 'working', turnStartedAt: 100 });
const rested = id => ({ id, status: 'idle', turnStartedAt: 100, lastTurnDurationMs: 30_000 });

// ── (a) OutcomeSignals ──

for (const n of [256, 257, 300, 500]) {
    test(`OutcomeTracker reports ${n}/${n} turn ends when a roster of ${n} cycles`, () => {
        const tracker = new OutcomeTracker();
        const roster = ids(n);
        tracker.prime(roster.map(working));
        for (const id of roster) tracker.updated(working(id));
        const ended = roster.flatMap(id => tracker.updated(rested(id)));
        assert.equal(ended.length, n);
        assert.deepEqual(ended.map(fact => fact.agentId), roster);
        assert.deepEqual(roster.flatMap(id => tracker.updated(rested(id))), [], 'each turn is reported once');
    });
}

test('OutcomeTracker keeps 300 sub-agents present at boot as history, and returns each once', () => {
    const tracker = new OutcomeTracker({ hasAgent: id => id === 'parent' });
    const children = ids(300, 'child');
    tracker.prime([working('parent'), ...children.map(id => ({ ...working(id), parentSessionId: 'parent' }))]);
    assert.deepEqual(children.flatMap(childId => tracker.dispatched({ parentId: 'parent', childId })), []);
    const returned = children.flatMap(id => tracker.removed({ id, parentSessionId: 'parent' }));
    assert.equal(returned.length, 300);
    assert.deepEqual(children.flatMap(childId => tracker.completed({ parentId: 'parent', childId })), []);
});

test('OutcomeTracker drops departed agents and stays bounded without departures', () => {
    const tracker = new OutcomeTracker();
    const roster = ids(400);
    for (const id of roster) tracker.added(rested(id));
    for (const id of roster.slice(100)) tracker.removed({ id });
    assert.deepEqual([...tracker._agents.keys()], roster.slice(0, 100));
    assert.deepEqual([...tracker._reportedTurn.keys()], roster.slice(0, 100));
    for (const id of ids(CEILING + 500, 'churn')) tracker.added(rested(id));
    assert.equal(tracker._agents.size, CEILING);
    assert.equal(tracker._reportedTurn.size, CEILING);
});

// ── (b) TerminalPresence ──

test('TerminalPresence sees 500/500 answered prompts and prunes departures with the World roster', () => {
    const presence = new TerminalPresence();
    const answered = [];
    // The controller's own wiring (AmbientAudioController).
    const observe = (agent) => { if (presence.observe(agent, NOW) != null) answered.push(agent.id); };
    const forget = agent => presence.forget(agent?.id);
    eventBus.on('agent:added', observe);
    eventBus.on('agent:updated', observe);
    eventBus.on('agent:removed', forget);
    try {
        const world = new World();
        const roster = ids(500).map(id => ({
            id, status: 'waiting_on_user', update(data) { Object.assign(this, data); },
        }));
        for (const agent of roster) world.addAgent(agent);
        for (const { id } of roster) world.updateAgent(id, { status: 'working' });
        assert.equal(answered.length, 500);
        assert.equal(presence.present(NOW).length, 500);

        for (const { id } of roster.slice(300)) world.removeAgent(id);
        const kept = roster.slice(0, 300).map(agent => agent.id);
        assert.deepEqual([...presence._seen.keys()], kept);
        assert.deepEqual([...presence._actedAt.keys()], kept);
    } finally {
        eventBus.off('agent:added', observe);
        eventBus.off('agent:updated', observe);
        eventBus.off('agent:removed', forget);
    }
});

test('TerminalPresence stays bounded without departures', () => {
    const presence = new TerminalPresence();
    for (const id of ids(CEILING + 500)) {
        presence.observe({ id, status: 'waiting_on_user' }, NOW);
        presence.observe({ id, status: 'working' }, NOW);
    }
    assert.equal(presence._seen.size, CEILING);
    assert.equal(presence._actedAt.size, CEILING);
});

// ── (c) Sequencer ──

const param = () => new Proxy({ value: 1 }, { get: (target, key) => (key in target ? target[key] : () => {}) });

function fakeNode() {
    const node = { connect: next => next, disconnect() {}, setPeriodicWave() {}, start() {}, stop() {} };
    for (const name of ['gain', 'pan', 'frequency', 'detune', 'Q', 'playbackRate', 'offset']) node[name] = param();
    return node;
}

const STEP = 0.25;
const HORIZON = 1.5;

function startBand(seed = 'gap-test') {
    setRngSeed(seed);
    const ctx = {
        currentTime: 0,
        sampleRate: 48000,
        createGain: fakeNode,
        createStereoPanner: fakeNode,
        createBiquadFilter: fakeNode,
        createOscillator: fakeNode,
        createBufferSource: fakeNode,
        createPeriodicWave: () => ({}),
        createBuffer: (channels, length, sampleRate) => ({
            length, sampleRate, numberOfChannels: channels, getChannelData: () => new Float32Array(length),
        }),
    };
    const seq = new Sequencer({
        context: ctx,
        musicClock: new MusicClock(),
        transport: { register(proc) { proc.rearm?.(ctx.currentTime); return proc; }, unregister() {} },
        now: () => ctx.currentTime,
        groupInput: fakeNode,
        stopGroup: () => ctx.currentTime,
        airSendFrom: fakeNode,
        wave: () => null,
        noiseSource: fakeNode,
    });
    const marks = [];
    seq.observe(mark => marks.push(mark));
    seq.setPhase('day');
    seq.start();
    seq.setLevel(1, 0.1);
    let cursor = 0;
    // One Transport tick at the current audio time.
    const tick = () => {
        const dropped = seq.schedule(Math.max(cursor, ctx.currentTime), ctx.currentTime + HORIZON);
        cursor = ctx.currentTime + HORIZON;
        return dropped;
    };
    const play = (seconds) => {
        for (const end = ctx.currentTime + seconds; ctx.currentTime < end; ctx.currentTime += STEP) tick();
    };
    return { seq, ctx, marks, tick, play };
}

const isChunk = mark => ['loop', 'chunk', 'interlude'].includes(mark.kind);
const isNote = mark => mark.kind === 'note';

test('a one-hour gap is one bounded window: < 5 ms, no chunk of the gap compiled', (t) => {
    let best = Infinity;
    let chunks = 0;
    // The fastest of several bands: the cost of the work, not of a busy host.
    for (let run = 0; run < 7; run++) {
        const { seq, ctx, marks, tick, play } = startBand(`gap-${run}`);
        play(20);
        const before = marks.length;
        ctx.currentTime += 3600;
        const startedAt = performance.now();
        tick();
        best = Math.min(best, performance.now() - startedAt);
        chunks = Math.max(chunks, marks.slice(before).filter(isChunk).length);
        seq.stop();
    }
    t.diagnostic(`1 h gap: ${best.toFixed(3)} ms, at most ${chunks} chunks compiled`);
    assert.ok(chunks <= 3, `${chunks} chunks compiled`);
    assert.ok(best < 5, `${best} ms`);
});

test('after any gap the band plays on at once and nothing lands in the past', () => {
    for (const gap of [2, 7, 15, 40, 60, 90, 120, 200, 600, 1800, 3600]) {
        for (const lead of [0.25, 5, 33, 94, 170]) {
            const label = `${gap} s gap after ${lead} s`;
            const { seq, ctx, marks, tick, play } = startBand(label);
            play(lead);
            const before = marks.length;
            ctx.currentTime += gap;
            const resumedAt = ctx.currentTime;
            tick();
            play(12);
            const after = marks.slice(before);
            const heard = after.filter(isNote);
            assert.ok(heard.every(mark => mark.t >= resumedAt), `${label}: a note in the past`);
            assert.ok(Math.min(...heard.map(mark => mark.t)) - resumedAt < 4, `${label}: silent on return`);
            // If the 12 s window lands inside the 1–2 s breath between two visits,
            // advance past the breath so the next piece opens.
            if (!seq.nowPlaying) play(3);
            assert.ok(seq.nowPlaying, `${label}: nothing is playing`);
            seq.stop();
        }
    }
});

test('a gap inside a pass rejoins it on its own bar grid', () => {
    const { seq, ctx, marks, tick, play } = startBand();
    play(10);
    const pass = marks.find(mark => mark.kind === 'loop');
    ctx.currentTime = pass.t0 + 9.5 * pass.barSec;
    const before = marks.length;
    tick();
    const chunk = marks.slice(before).find(isChunk);
    assert.equal(chunk.piece, pass.piece);
    assert.equal(chunk.t0, pass.t0);
    assert.equal(chunk.bar, 9, 'the four-bar chunk that holds the playhead');
    assert.equal(seq.nowPlaying.bar, 10);
    seq.stop();
});

test('a gap past the visit opens the next one from its first note', () => {
    const { seq, ctx, marks, tick, play } = startBand();
    play(10);
    const before = marks.length;
    ctx.currentTime += 1800;
    const resumedAt = ctx.currentTime;
    tick();
    play(5);
    const starts = marks.slice(before).filter(mark => mark.kind === 'start');
    assert.equal(starts.length, 1, 'one visit is planned, not every visit of the gap');
    assert.ok(starts[0].t >= resumedAt && starts[0].t < resumedAt + 1);
    seq.stop();
});
