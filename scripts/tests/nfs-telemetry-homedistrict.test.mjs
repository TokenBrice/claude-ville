import test from 'node:test';
import assert from 'node:assert/strict';
import { BehaviorTelemetry } from '../../claudeville/src/presentation/character-mode/BehaviorTelemetry.js';
import { homeDistrictFor, updateHomeDistrictContext } from '../../claudeville/src/presentation/character-mode/HomeDistrict.js';

test('default telemetry records all 500 agents once per sample and reports overflow at 513', () => {
    const counter = new BehaviorTelemetry({ buildingTypes: ['forge'] });
    counter.beginSample(0);
    for (let i = 0; i < 500; i++) {
        counter.observeAgent(i, 'forge', 'forge', false);
        counter.observeAgent(i, null, null, true);
    }
    const metrics = counter.endSample();
    assert.equal(metrics.activeAgents, 500);
    assert.equal(metrics.trackedAgents, 500);
    assert.equal(metrics.droppedAgentSamples, 0);
    assert.equal(metrics.buildings.forge.agentSeconds, 125);
    assert.equal(metrics.movingSamplePercent, 0);
    assert.equal(metrics.distinctDestinationsByAgent[499], 1);

    counter.beginSample(250);
    for (let i = 0; i < 513; i++) counter.observeAgent(i, 'forge', 'forge', false);
    counter.endSample();
    assert.equal(metrics.activeAgents, 512);
    assert.equal(metrics.trackedAgents, 512);
    assert.equal(metrics.droppedAgentSamples, 1);
});

test('slots return only after the last sample expires and carry no history across reuse', () => {
    const counter = new BehaviorTelemetry({ maxAgents: 2, windowMs: 500 });
    counter.beginSample(0);
    counter.observeAgent('old', null, 'forge', false, false, 1);
    counter.observeAgent('live', null, 'archive', false);
    counter.endSample();
    counter.beginSample(250);
    counter.observeAgent('live', null, 'forge', false);
    counter.observeAgent('new', null, null, false);
    const metrics = counter.endSample();
    assert.equal(metrics.droppedAgentSamples, 1);
    assert.equal(metrics.distinctDestinationsByAgent.live, 2);

    counter.beginSample(500);
    counter.observeAgent('new', null, null, false, false, 2);
    counter.observeAgent('live', null, 'harbor', false);
    counter.endSample();
    assert.deepEqual({ ...metrics.distinctDestinationsByAgent }, { live: 2, new: 0 });
    assert.equal(metrics.agentSamples, 3);
    assert.equal(metrics.bubbleSlotChanges, 0);
    assert.equal(metrics.droppedAgentSamples, 1);

    counter.beginSample(2000);
    for (const id of ['a', 'b', 'c']) counter.observeAgent(id, null, 'archive', false);
    counter.endSample();
    assert.deepEqual({ ...metrics.distinctDestinationsByAgent }, { a: 1, b: 1 });
    assert.equal(metrics.droppedAgentSamples, 2);
});

test('500 unchanged calls skip reclassification across context snapshots, including unknown shells', () => {
    let classifications = 0;
    // The classifier converts the tool name to a string once on entry.
    const tool = { toString() { classifications++; return 'Bash'; } };
    const sprites = Array.from({ length: 500 }, (_, id) => ({
        agent: { id: `worker-${id}`, projectPath: '/repo', currentTool: tool, currentToolInput: id % 2 ? 'git status' : 'echo ready' },
    }));
    updateHomeDistrictContext(sprites, 0);
    assert.equal(classifications, 500);
    sprites[0].agent = { ...sprites[0].agent };
    updateHomeDistrictContext(sprites, 2000);
    assert.equal(classifications, 500);
    sprites[0].agent.currentToolInput = 'npm test';
    updateHomeDistrictContext(sprites, 4000);
    assert.equal(classifications, 501);
    updateHomeDistrictContext(sprites.slice(1), 6000);
    updateHomeDistrictContext(sprites, 8000);
    assert.equal(classifications, 502, 'only the departed session lost its cache entry');
});

test('cached project mix matches direct weighting as inputs, tools, projects and loads change', () => {
    const agent = { id: 'worker', projectPath: '/a', currentTool: 'Bash', currentToolInput: { command: 'git status' } };
    const sprite = { agent, behavior: { building: 'forge' } };
    function check(now, projectPath, toolMix, loads) {
        updateHomeDistrictContext([sprite], now);
        for (let i = 0; i < 96; i++) {
            const probe = { id: `probe-${i}`, projectPath };
            const actual = homeDistrictFor(probe, { now });
            // Bypass the two-minute home hold to compare with explicit evidence.
            assert.equal(actual, homeDistrictFor(probe, { now: now + 120000, toolMix, loads }));
        }
    }
    check(10000, '/a', { harbor: 1 }, { forge: 1 });
    agent.projectPath = '/b';
    sprite.visitRole = 'stroll';
    check(12000, '/b', { harbor: 1 }, {});
    agent.currentToolInput.command = 'npm test';
    check(14000, '/b', { taskboard: 1 }, {});
    agent.currentTool = 'Edit';
    check(16000, '/b', { forge: 1 }, {});
    agent.currentTool = null;
    agent.currentToolInput = null;
    agent.lastTool = 'Bash';
    agent.lastToolInput = 'echo ready';
    check(18000, '/b', {}, {});
    agent.lastToolInput = 'git status';
    check(20000, '/b', { harbor: 1 }, {});
});
