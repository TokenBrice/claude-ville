// Overload-harness scenarios and the CLI flags that select them (browser-free).
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
    characterBodies, getWorldScenario, listWorldScenarios,
} from '../../claudeville/src/presentation/character-mode/__simfixture__/WorldScenarios.js';
import { getModelVisualIdentity } from '../../claudeville/src/presentation/shared/ModelVisualIdentity.js';
import { parseArgs } from '../smoke/world-fps-benchmark.mjs';

const bodyOf = agent => getModelVisualIdentity(agent.model, agent.effort, agent.provider, agent.id, {
    chiefOfStaffScope: agent.chiefOfStaffScope,
}).spriteId;
const distinct = values => new Set(values).size;

test('perf-N-agents yields N working agents up to 600', () => {
    for (const count of [1, 200, 201, 300, 500, 600]) {
        const scenario = getWorldScenario(`perf-${count}-agents`);
        assert.equal(scenario.id, `perf-${count}-agents`);
        assert.equal(scenario.agents.length, count);
        assert.equal(distinct(scenario.agents.map(agent => agent.id)), count);
        assert.ok(scenario.agents.every(agent => agent.status === 'working' && agent.currentTool));
        assert.equal(scenario.metadata.expectedAgentCount, count);
    }
    assert.deepEqual(getWorldScenario('perf-500-agents'), getWorldScenario('perf-500-agents'));
    // Raising the cap must not move an agent of the smaller swarms.
    assert.deepEqual(getWorldScenario('perf-500-agents').agents.slice(0, 200), getWorldScenario('perf-200-agents').agents);
    for (const id of ['perf-0-agents', 'perf-601-agents', 'perf-601-agents-46models']) {
        assert.equal(getWorldScenario(id).id, 'mixed-tools');
    }
});

test('the all-models swarms deal every manifest character body', () => {
    const manifest = readFileSync(new URL('../../claudeville/assets/sprites/manifest.yaml', import.meta.url), 'utf8');
    const manifestBodies = new Set([...manifest.matchAll(/\bid:\s*(agent\.[a-z0-9.]+)/g)].map(match => match[1]));
    assert.deepEqual(new Set(characterBodies().map(body => body.spriteId)), manifestBodies);
    for (const count of [300, 500]) {
        const { agents, metadata } = getWorldScenario(`perf-${count}-agents-46models`);
        assert.equal(agents.length, count);
        assert.equal(distinct(agents.map(agent => agent.id)), count);
        const bodies = distinct(agents.map(bodyOf));
        assert.ok(bodies >= 30);
        assert.equal(bodies, manifestBodies.size);
        assert.equal(metadata.expectedBodyCount, bodies);
    }
});

test('perf-crowd-crossing starts below the crowd gate and grows past it once', () => {
    const { agents, timeline, metadata } = getWorldScenario('perf-crowd-crossing');
    const { startCount, peakCount, threshold, crossAtMs } = metadata.crowdCrossing;
    assert.deepEqual([agents.length, startCount, threshold], [76, 76, 96]);
    assert.ok(timeline.every(step => step.event === 'agent:add' && step.agent.id === step.agentId));
    assert.equal(agents.length + timeline.length, peakCount);
    assert.ok(peakCount > threshold);
    assert.equal(distinct([...agents, ...timeline.map(step => step.agent)].map(agent => agent.id)), peakCount);
    assert.equal(agents.length + timeline.filter(step => step.ts < crossAtMs).length, threshold - 1);
    assert.equal(agents.length + timeline.filter(step => step.ts <= crossAtMs).length, threshold);
    assert.equal(distinct(agents.map(bodyOf)), characterBodies().length);
});

test('perf-300-outage-storm mixes urgent, errored and rate-limited agents', () => {
    const { agents, metadata } = getWorldScenario('perf-300-outage-storm');
    assert.equal(agents.length, 300);
    const count = status => agents.filter(agent => agent.status === status).length;
    assert.deepEqual(
        [count('waiting_on_user'), count('errored'), count('rate_limited'), count('working')],
        [90, 75, 75, 60],
    );
    assert.equal(metadata.expectedWaitingOnUserCount, 90);
    const waiting = agents.filter(agent => agent.status === 'waiting_on_user');
    assert.deepEqual(new Set(waiting.map(agent => agent.waitReason)), new Set(['approval', 'question', 'plan_review']));
    assert.ok(waiting.every(agent => Number.isFinite(agent.awaitingSince)));
    assert.ok(agents.every(agent => (agent.status === 'working') === Boolean(agent.currentTool)));
});

test('the presets are listed once and resolve to themselves', () => {
    const ids = listWorldScenarios().map(scenario => scenario.id);
    assert.equal(distinct(ids), ids.length);
    for (const id of [
        'perf-300-agents', 'perf-500-agents', 'perf-300-agents-46models', 'perf-500-agents-46models',
        'perf-crowd-crossing', 'perf-300-outage-storm',
    ]) {
        assert.ok(ids.includes(id));
        assert.equal(getWorldScenario(id).id, id);
    }
});

test('live parity selects overload swarms and leaves its defaults alone', () => {
    const live = (...flags) => parseArgs(['--mode=live-parity', ...flags]);
    const defaults = live();
    assert.deepEqual([defaults.scenarios, defaults.counts, defaults.cpuThrottle],
        [['w2-live-100-agents', 'w2-live-150-agents'], [100, 150], 1]);
    assert.deepEqual(live('--agents=300,500').scenarios, ['perf-300-agents', 'perf-500-agents']);
    const all = live('--agents=500', '--models=all', '--cpu-throttle=4');
    assert.deepEqual([all.scenarios, all.counts, all.cpuThrottle], [['perf-500-agents-46models'], [500], 4]);
    assert.deepEqual(live('--models=all', '--counts=150').scenarios, ['perf-150-agents-46models']);
    const named = live('--scenario=perf-crowd-crossing,perf-500-agents');
    assert.deepEqual([named.scenarios, named.counts], [['perf-crowd-crossing', 'perf-500-agents'], [76, 500]]);
    for (const flags of [
        ['--agents=601'], ['--agents=0'], ['--models=some'], ['--cpu-throttle=0.5'], ['--cpu-throttle=x'],
        ['--scenario=no-such-swarm'], ['--agents=300', '--scenario=perf-500-agents'],
        ['--scenario=perf-500-agents', '--models=all'],
    ]) assert.throws(() => live(...flags), undefined, flags.join(' '));
    for (const flag of ['--agents=300', '--models=all', '--cpu-throttle=4']) {
        assert.throws(() => parseArgs(['--mode=soak', flag]), /live-parity only/);
        assert.throws(() => parseArgs([flag]), /live-parity only/);
    }
});
