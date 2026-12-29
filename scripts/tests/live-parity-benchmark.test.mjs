import assert from 'node:assert/strict';
import test from 'node:test';
import { getWorldScenario, listWorldScenarios } from '../../claudeville/src/presentation/character-mode/__simfixture__/WorldScenarios.js';
import { measureLiveParityWindow, parseArgs } from '../smoke/world-fps-benchmark.mjs';
import { buildWorldQuery } from '../smoke/support/world-bench.mjs';
import { captureCaseId, parseArgs as captureArgs } from '../visual/capture.mjs';

test('live swarms are deterministic, clustered and active throughout the timeline', async () => {
  const fresh = await import('../../claudeville/src/presentation/character-mode/__simfixture__/WorldScenarios.js?fresh');
  const ids = listWorldScenarios().map(item => item.id);
  assert.equal(new Set(ids).size, ids.length);
  for (const count of [50, 100, 150]) {
    const id = `w2-live-${count}-agents`;
    assert.ok(ids.includes(id));
    const scenario = getWorldScenario(id);
    assert.deepEqual(scenario, fresh.getWorldScenario(id));
    const { agents, timeline, metadata } = scenario;
    assert.equal(metadata.expectedAgentCount, count);
    assert.equal(agents.length, count);
    const workers = new Set(agents.map(agent => agent.id));
    assert.equal(workers.size, count);
    assert.ok(agents.every(agent => agent.status === 'working' && agent.currentTool && agent.currentToolInput));
    assert.ok(agents.every(agent => /^V3-\d{3} Tests: worker\/src\/module-/.test(agent.name)));
    assert.deepEqual(new Set(agents.map(agent => agent.provider)), new Set(['claude', 'deepseek', 'codex', 'antigravity']));
    assert.equal(new Set(agents.map(agent => agent.model)).size, 4);
    const nearby = (x, y) => agents.filter(({ position }) =>
      Math.abs(position.tileX - x) < 2 && Math.abs(position.tileY - y) < 2).length;
    assert.equal(nearby(5, 34) + nearby(13, 35), count * 0.7);
    for (const [x, y] of [[27, 30], [9, 17], [25, 37], [16, 19], [29, 20]]) {
      assert.equal(nearby(x, y), count * 0.06);
    }
    const plans = agents.filter(agent => agent.todos?.length).map(agent => agent.todos);
    assert.ok(plans.every(plan => plan.filter(todo => todo.status === 'in_progress').length === 1));
    assert.deepEqual(plans.map(plan => [plan.filter(todo => todo.status === 'completed').length, plan.length]),
      [[4, 5], [3, 6], [7, 10]]);
    assert.ok(timeline.every(step => workers.has(step.agentId) && (!step.status || step.status === 'working')));
    const active = timeline.filter(step => step.ts > 8500 && step.ts <= 16500);
    assert.ok(active.some(step => step.tool && !step.gitEvent));
    assert.deepEqual(new Set(active.filter(step => step.gitEvent).map(step => step.gitEvent.type)), new Set(['commit', 'push']));
  }
  assert.equal(getWorldScenario('perf-103-agents').agents.length, 103);
  assert.equal(getWorldScenario('dense-100-agents').agents.filter(agent => agent.status === 'working').length, 80);
});

test('live parity defaults to the 1440p night WebGPU workload with Frontier enabled', () => {
  const opts = parseArgs(['--mode=live-parity']);
  assert.deepEqual(opts.counts, [100, 150]);
  assert.deepEqual(opts.scenarios, ['w2-live-100-agents', 'w2-live-150-agents']);
  assert.deepEqual([opts.durationSeconds, opts.warmupSeconds, opts.repetitions], [8, 4, 1]);
  assert.deepEqual(opts.viewports, [{ width: 2560, height: 1440 }]);
  assert.deepEqual(opts.conditions, [{ hour: 49 / 60, weather: 'clear' }]);
  assert.deepEqual(buildWorldQuery(opts), { renderer: 'webgpu', frontier: '1' });
  assert.deepEqual(opts.zooms, ['2']);
  assert.equal(opts.sidebar, 'collapsed');
  assert.equal(opts.cameraMode, 'auto');
});

test('live parity accepts overrides in either order and rejects incompatible cases', () => {
  const opts = parseArgs([
    '--counts=50,100,150', '--duration', '5', '--warmup=0', '--repetitions=3', '--viewport=1920x1080',
    '--frontier=0', '--zoom=3', '--sidebar=expanded', '--camera-mode=fixed', '--out=result.json', '--mode=live-parity',
  ]);
  assert.deepEqual(opts.scenarios, ['w2-live-50-agents', 'w2-live-100-agents', 'w2-live-150-agents']);
  assert.deepEqual([opts.durationSeconds, opts.warmupSeconds, opts.repetitions], [5, 0, 3]);
  assert.deepEqual(opts.viewports, [{ width: 1920, height: 1080 }]);
  assert.equal(buildWorldQuery(opts).frontier, '0');
  assert.deepEqual(opts.zooms, ['3']);
  assert.deepEqual([opts.sidebar, opts.cameraMode, opts.out], ['expanded', 'fixed', 'result.json']);
  const long = parseArgs(['--mode=live-parity', '--duration-seconds=11', '--warmup-seconds=2']);
  assert.deepEqual([long.durationSeconds, long.warmupSeconds], [11, 2]);
  for (const flag of ['--counts=103', '--counts=,', '--scenario=perf-50-agents', '--duration=0', '--zoom=bogus', '--weather=rain']) {
    assert.throws(() => parseArgs(['--mode=live-parity', flag]));
  }
  assert.throws(() => parseArgs(['--mode=soak', '--counts=50']), /does not apply/);
});

test('night Frontier capture is explicit, WebGPU-only and leaves the six references intact', () => {
  const flag = '--scenarios=dense-100-night-frontier';
  const opts = captureArgs([flag]);
  assert.equal(opts.scenarios.length, 1);
  const [item] = opts.scenarios;
  assert.equal(item.scenario, 'dense-100-agents');
  assert.equal(item.frontier, true);
  assert.equal(item.hour, 49 / 60);
  assert.equal(item.weather, 'clear');
  assert.equal(captureCaseId(item, opts.sizes[0], opts), 'dense-100-night-1920x1080-webgpu-frontier');
  assert.throws(() => captureArgs([flag, '--backend=canvas']), /requires --backend=webgpu/);
  assert.equal(captureArgs([]).scenarios.length, 6);
  assert.ok(!captureArgs(['--scenarios=all']).scenarios.some(other => other.id === item.id));
});

test('a skipped paint extends the paint gap while rAF and GPU counters use the whole window', async t => {
  const times = [0, 16.7, 33.4, 50, 66.7];
  const gpuWorld = {
    isActive: () => true,
    getDiagnostics: () => ({
      textureEvictions: 15 - times.length, albedoPage: { repacks: times.length ? 3 : 4 },
      uploadBytes: 1000 - times.length * 20, sceneTextureBindings: { groupsBound: 53 },
      resources: { totalBytes: 4096 }, gpuMemoryBudgetBytes: 8192, gpuMs: 7, gpuMsP25: 4,
    }),
  };
  const renderer = { presentGeneration: 10, gpuWorld };
  globalThis.window = { __claudeVilleApp: { renderer } };
  globalThis.requestAnimationFrame = callback => {
    const time = times.shift();
    assert.ok(Number.isFinite(time));
    if (time !== 50) renderer.presentGeneration++;
    callback(time);
  };
  t.after(() => {
    delete globalThis.window;
    delete globalThis.requestAnimationFrame;
  });
  const result = await measureLiveParityWindow({ evaluate: (fn, value) => fn(value) }, 65);
  assert.deepEqual([result.paints, result.ticks], [3, 4]);
  assert.ok(result.paintedFps < result.rafFps);
  assert.deepEqual([result.meanMs, result.maxMs, result.frameBudgetHitShare60Hz], [25, 33.3, 0.5]);
  assert.deepEqual([result.evictions, result.albedoPageRepacks, result.uploadBytes], [4, 1, 80]);
  assert.deepEqual([result.gpuMs, result.gpuMsP25, result.groupsBound], [7, 4, 53]);
  assert.deepEqual([result.totalGpuBytes, result.gpuMemoryBudgetBytes], [4096, 8192]);
});

test('crowd crossing needs both thresholds strictly inside the measured window', async t => {
  const flags = ['--mode=live-parity', '--scenario=perf-crowd-crossing'];
  for (const duration of [1, 5]) {
    assert.throws(() => parseArgs([...flags, `--duration=${duration}`]), /duration must exceed 5 seconds/);
  }
  const { durationSeconds } = parseArgs([...flags, '--duration=6']);
  const { agents, timeline } = getWorldScenario('perf-crowd-crossing');
  const world = { agents: new Set(agents.map(agent => agent.id)) };
  const arrivals = new Map();
  const pending = [];
  let now = 0;
  const renderer = {
    presentGeneration: 0,
    gpuWorld: {
      isActive: () => true,
      getDiagnostics: () => ({ textureEvictions: 0, albedoPage: { repacks: 0 }, uploadBytes: 0, resources: { totalBytes: 0 } }),
    },
  };
  const agentSimulator = {
    _timers: [],
    _applyStep(step) {
      world.agents.add(step.agentId);
      arrivals.set(world.agents.size, now);
    },
  };
  globalThis.window = { __claudeVilleApp: { renderer, world, agentSimulator } };
  t.mock.method(globalThis, 'setTimeout', (callback, delay) => pending.push({ at: now + delay, callback }));
  globalThis.requestAnimationFrame = callback => {
    now = now ? now + 250 : 40_000;
    while (pending[0]?.at <= now) pending.shift().callback();
    renderer.presentGeneration++;
    callback(now);
  };
  t.after(() => {
    delete globalThis.window;
    delete globalThis.requestAnimationFrame;
  });
  const page = { evaluate: (fn, args) => fn(args) };
  const result = await measureLiveParityWindow(page, durationSeconds * 1000, timeline);
  assert.equal(result.populationBefore, 76);
  assert.equal(result.populationAfter, 100);
  assert.equal(arrivals.get(80), 41_000);
  assert.equal(arrivals.get(96), 45_000);
});
