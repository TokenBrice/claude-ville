// Contracts for AgentSimulator, ReplayClock, and the full WorldScenarios catalog.
import test from 'node:test';
import assert from 'node:assert/strict';

import { World } from '../../claudeville/src/domain/entities/World.js';
import AgentSimulator from '../../claudeville/src/presentation/character-mode/__simfixture__/AgentSimulator.js';
import { ReplayClock } from '../../claudeville/src/presentation/character-mode/__simfixture__/ReplayClock.js';
import {
    getWorldScenario,
    listWorldScenarios,
} from '../../claudeville/src/presentation/character-mode/__simfixture__/WorldScenarios.js';

test('AgentSimulator logs step errors, increments stepFailureCount, and supports strict onStepError', (t) => {
    const errors = [];
    t.mock.method(console, 'error', (...args) => errors.push(args));

    const world = new World();
    const brokenStep = { ts: 100, event: 'agent:observed', agentId: 'a1', update: null };
    const sim = new AgentSimulator({
        world,
        timelapse: true,
        scenario: { id: 'broken-step', agents: [{ id: 'a1', name: 'One' }], timeline: [brokenStep] },
    });
    sim.start();
    sim.advanceReplay(sim.replayClock.duration, false);
    assert.equal(sim.stepFailureCount, 1);
    assert.equal(errors.length, 1);
    assert.match(String(errors[0][0]), /AgentSimulator/);
    sim.stop();

    const captured = [];
    const strictSim = new AgentSimulator({
        world,
        timelapse: true,
        scenario: { id: 'broken-step-strict', agents: [{ id: 'a1', name: 'One' }], timeline: [brokenStep] },
        onStepError: (err, step) => {
            captured.push({ err, step });
            throw err;
        },
    });
    strictSim.start();
    assert.throws(() => strictSim.advanceReplay(strictSim.replayClock.duration, false), TypeError);
    assert.equal(strictSim.stepFailureCount, 1);
    assert.equal(captured.length, 1);
    assert.equal(captured[0].step.event, 'agent:observed');
    strictSim.stop();
});

test('ReplayClock clamps negative and non-finite dt to zero without stalling', () => {
    const clock = new ReplayClock(null, new Date(2026, 9, 15, 12, 0, 0));
    clock.advance(5_000, false);
    const { elapsed, playhead, now } = clock;
    assert.equal(elapsed, 5_000);
    assert.equal(playhead, 5_000);

    clock.advance(-10_000, false);
    assert.equal(clock.elapsed, elapsed);
    assert.equal(clock.playhead, playhead);
    assert.equal(clock.now, now);

    clock.advance(Number.NaN, false);
    assert.equal(clock.elapsed, elapsed);
    assert.equal(clock.playhead, playhead);
    assert.equal(clock.now, now);

    // Subsequent forward delta advances immediately without needing to recover lost debt.
    clock.advance(1_000, false);
    assert.equal(clock.elapsed, 6_000);
    assert.equal(clock.playhead, 6_000);
    assert.ok(clock.now > now);
});

test('AgentSimulator guards zero _timelineSpan on recorded git:event steps without producing NaN', () => {
    const world = new World();
    const at = Date.parse('2026-11-17T12:00:00Z');
    const sim = new AgentSimulator({
        world,
        recordedDay: {
            lower: at,
            upper: at,
            scenario: {
                agents: [],
                timeline: [
                    { ts: 0, event: 'git:event', gitEvent: { id: 'g-zero', type: 'commit', sha: 'a'.repeat(40) } },
                ],
            },
        },
        onStepError: (err) => { throw err; },
    });
    sim.start();
    assert.equal(sim._timelineSpan, 0);
    sim.advanceReplay(1_000, false);
    assert.equal(sim.stepFailureCount, 0);
    assert.equal(sim.pendingGit.length, 1);
    assert.equal(sim.pendingGit[0].id, 'g-zero');
    assert.ok(Number.isFinite(sim.pendingGit[0].timestamp), 'timestamp stays finite when _timelineSpan === 0');
    sim.stop();
});

test('getWorldScenario warns on unknown scenario IDs while preserving the mixed-tools fallback', (t) => {
    const warnings = [];
    t.mock.method(console, 'warn', (...args) => warnings.push(args.join(' ')));

    const fallback = getWorldScenario('definitely-not-a-scenario');
    assert.equal(fallback.id, 'mixed-tools');
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /definitely-not-a-scenario/);
    assert.match(warnings[0], /mixed-tools/);
});

test('all listed WorldScenarios replay cleanly with zero step failures and no duplicate gitEvent IDs', () => {
    const listed = listWorldScenarios();
    assert.equal(listed.length, 43, `expected 43 listed scenarios, found ${listed.length}`);

    for (const { id } of listed) {
        const scenario = getWorldScenario(id);
        assert.equal(scenario.id, id, `scenario ${id} resolves to itself`);

        const world = new World();
        const sim = new AgentSimulator({
            world,
            timelapse: true,
            scenario,
            onStepError: (err, step) => {
                throw new Error(`Scenario ${id} failed on step ${JSON.stringify(step)}: ${err?.message || err}`);
            },
        });
        sim.start();
        const stepDt = Math.ceil(sim.replayClock.duration / 4);
        for (let i = 0; i < 4; i += 1) {
            sim.advanceReplay(stepDt, false);
        }
        assert.equal(sim.stepFailureCount, 0, `${id} completed with zero step failures`);

        for (const agent of world.agents.values()) {
            const gitIds = (agent.gitEvents || []).map((event) => event?.id).filter(Boolean);
            assert.equal(
                new Set(gitIds).size,
                gitIds.length,
                `${id} agent ${agent.id} has duplicate gitEvent IDs`,
            );
        }

        sim.stop();
        assert.equal(world.agents.size, 0, `${id} stop() cleans up all seeded agents`);
    }
});
