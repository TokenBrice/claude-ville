import test from 'node:test';
import assert from 'node:assert/strict';

import {
  FRONTIER_SHED_ORDER,
  GPU_MATERIAL_CLASSES,
  buildStableGpuBatches,
  clampGpuLights,
  isAttentionLight,
  localLightPhaseForLighting,
  materialClassId,
  isSoftwareRasterizer,
  forcedGpuWorldRendererMode,
  isChromiumBrowser,
  resolveFrontierPolicy,
  resolveGpuWorldRendererMode,
  shouldProbeWebGpu,
  webGpuOutcomeSkipsProbe,
  WEBGPU_NO_ADAPTER_RECHECK_MS,
} from '../../claudeville/src/presentation/character-mode/gpu/GpuWorldPolicy.js';
import {
  applyGradeToRgb,
  evaluateGrade,
  GRADE_AMBIENT_FLOOR,
  GRADE_EXPOSURE_FLOOR,
} from '../../claudeville/src/presentation/character-mode/GradeEvaluator.js';
import {
  buildGpuWorldRecords,
  gpuMaterialNameForBuilding,
  gpuMaterialNameForProp,
} from '../../claudeville/src/presentation/character-mode/gpu/GpuSceneBuilder.js';

test('GPU renderer is the default after parity gates pass with a Canvas escape hatch', () => {
  assert.equal(resolveGpuWorldRendererMode('', { webgl2: true }), 'webgl');
  assert.equal(resolveGpuWorldRendererMode('?renderer=canvas', { webgl2: true }), 'canvas');
  assert.equal(resolveGpuWorldRendererMode('?renderer=webgl', { webgl2: false }), 'canvas');
});

test('Stage B: Chromium defaults to WebGPU; Safari and Firefox default to WebGL2', () => {
  const hardware = { webgl2: true, softwareRaster: false };
  assert.equal(resolveGpuWorldRendererMode('', { ...hardware, webgpu: true, chromium: true }), 'webgpu');
  assert.equal(resolveGpuWorldRendererMode('?renderer=bogus', { ...hardware, webgpu: true, chromium: true }), 'webgpu');
  // Not Chromium (Safari has WebGPU; it stays opt-in): WebGL2.
  assert.equal(resolveGpuWorldRendererMode('', { ...hardware, webgpu: true, chromium: false }), 'webgl');
  // Chromium whose adapter, device or pipelines failed: WebGL2, never Canvas.
  assert.equal(resolveGpuWorldRendererMode('', { ...hardware, webgpu: false, chromium: true }), 'webgl');
  // A software rasterizer or a fallback adapter still takes the Canvas world.
  assert.equal(resolveGpuWorldRendererMode('', { webgl2: true, softwareRaster: true, webgpu: true, chromium: true }), 'canvas');
  assert.equal(resolveGpuWorldRendererMode('', { ...hardware, webgpu: false, webgpuSoftware: true, chromium: true }), 'canvas');
  // An explicit mode always wins over the default.
  assert.equal(resolveGpuWorldRendererMode('?renderer=webgl', { ...hardware, webgpu: true, chromium: true }), 'webgl');
  assert.equal(resolveGpuWorldRendererMode('?renderer=canvas', { ...hardware, webgpu: true, chromium: true }), 'canvas');
  assert.equal(resolveGpuWorldRendererMode('?renderer=webgpu', { ...hardware, webgpu: true, chromium: false }), 'webgpu');
});

test('WebGPU is requested when forced anywhere, or by default in Chromium on hardware', () => {
  const chrome = { chromium: true, gpu: true, softwareRaster: false };
  assert.equal(shouldProbeWebGpu('', chrome), true);
  assert.equal(shouldProbeWebGpu('?renderer=bogus', chrome), true);
  assert.equal(shouldProbeWebGpu('?renderer=webgl', chrome), false);
  assert.equal(shouldProbeWebGpu('?renderer=canvas', chrome), false);
  assert.equal(shouldProbeWebGpu('?postfx=0', chrome), false);
  assert.equal(shouldProbeWebGpu('?renderer=webgpu&postfx=0', chrome), false);
  assert.equal(shouldProbeWebGpu('', { ...chrome, gpu: false }), false);
  assert.equal(shouldProbeWebGpu('', { ...chrome, softwareRaster: true }), false);
  assert.equal(shouldProbeWebGpu('', { ...chrome, chromium: false }), false);
  assert.equal(shouldProbeWebGpu('?renderer=webgpu', { ...chrome, chromium: false }), true);
});

test('Chromium detection prefers UA-CH brands and falls back to the UA string', () => {
  const brands = (...names) => ({ userAgentData: { brands: names.map(brand => ({ brand, version: '153' })) }, userAgent: '' });
  assert.equal(isChromiumBrowser(brands('Google Chrome', 'Not_A Brand', 'Chromium')), true);
  assert.equal(isChromiumBrowser(brands('HeadlessChrome', 'Not_A Brand', 'Chromium')), true);
  assert.equal(isChromiumBrowser(brands('Microsoft Edge', 'Chromium')), true);
  assert.equal(isChromiumBrowser(brands('Not_A Brand')), false);
  const ua = userAgent => ({ userAgent, userAgentData: { brands: [] } });
  assert.equal(isChromiumBrowser(ua('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/153.0.0.0 Safari/537.36')), true);
  assert.equal(isChromiumBrowser(ua('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/153.0.8010.12 Safari/537.36')), true);
  assert.equal(isChromiumBrowser({ userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15' }), false);
  assert.equal(isChromiumBrowser({ userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:140.0) Gecko/20100101 Firefox/140.0' }), false);
  assert.equal(isChromiumBrowser({ userAgent: 'Mozilla/5.0 (iPad; CPU OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/153.0 Mobile/15E148 Safari/604.1' }), false);
  assert.equal(isChromiumBrowser(undefined), false);
});

test('?renderer=webgpu always lands on a backend that can run', () => {
  const hardware = { webgl2: true, softwareRaster: false };
  assert.equal(resolveGpuWorldRendererMode('?renderer=webgpu', { ...hardware, webgpu: true }), 'webgpu');
  assert.equal(forcedGpuWorldRendererMode('?renderer=WebGPU'), 'webgpu');
  // No adapter, device or pipelines: WebGL2 first, Canvas second.
  assert.equal(resolveGpuWorldRendererMode('?renderer=webgpu', { ...hardware, webgpu: false }), 'webgl');
  assert.equal(resolveGpuWorldRendererMode('?renderer=webgpu', { webgl2: false, webgpu: false }), 'canvas');
  // A fallback (software) adapter takes the Canvas world, like a software rasterizer.
  assert.equal(resolveGpuWorldRendererMode('?renderer=webgpu', { ...hardware, webgpu: false, webgpuSoftware: true }), 'canvas');
});

test('a software rasterizer defaults to the Canvas world unless WebGL is forced', () => {
  const software = { webgl2: true, softwareRaster: true };
  assert.equal(resolveGpuWorldRendererMode('', software), 'canvas');
  assert.equal(resolveGpuWorldRendererMode('?renderer=webgl', software), 'webgl');
  assert.equal(resolveGpuWorldRendererMode('?renderer=canvas', software), 'canvas');
  // Only exactly `webgl` / `canvas` (any case) forces a mode and may skip the
  // software-raster probe; an empty or unknown value takes the default.
  assert.equal(forcedGpuWorldRendererMode('?renderer=WebGL'), 'webgl');
  assert.equal(forcedGpuWorldRendererMode('?renderer=CANVAS'), 'canvas');
  for (const search of ['', '?renderer=', '?renderer=bogus', '?renderer=webgl2', '?postfx=0']) {
    assert.equal(forcedGpuWorldRendererMode(search), null, search);
    assert.equal(resolveGpuWorldRendererMode(search, software), 'canvas', search);
  }
  for (const name of [
    'ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (LLVM 10.0.0) (0x0000C0DE)), SwiftShader driver)',
    'llvmpipe (LLVM 15.0.7, 256 bits)',
    'ANGLE (Microsoft, Microsoft Basic Render Driver Direct3D11 vs_5_0 ps_5_0, D3D11)',
  ]) assert.equal(isSoftwareRasterizer(name), true, name);
  for (const name of [
    'ANGLE (Apple, ANGLE Metal Renderer: Apple M5 Pro, Unspecified Version)',
    'ANGLE (NVIDIA, NVIDIA GeForce RTX 4090 Direct3D11 vs_5_0 ps_5_0, D3D11)',
    'Mesa Intel(R) UHD Graphics 620 (KBL GT2)',
    'Apple GPU',
    '',
  ]) assert.equal(isSoftwareRasterizer(name), false, name);
});

test('each over-budget timer window sheds exactly one enabled feature in order', () => {
  assert.deepEqual(FRONTIER_SHED_ORDER, ['shafts', 'gi', 'mirrorCadence', 'windRippleDensity']);
  assert.ok(Object.isFrozen(FRONTIER_SHED_ORDER));
  for (const [ultrawide, frameCeilingMs] of [[false, 8.50], [true, 12.90]]) {
    const options = {
      backend: 'webgpu', qualityTier: 'FULL', giEvidencePromoted: true, ultrawide,
      frontierFlags: { surfaceDepth: true, waterlineContact: true },
    };
    let policy = resolveFrontierPolicy({ ...options, frameTimeMs: frameCeilingMs });
    assert.equal(policy.shed, null);
    assert.equal(policy.frameCeilingMs, frameCeilingMs);
    for (const key of FRONTIER_SHED_ORDER) {
      const prev = policy.frontierFlags;
      policy = resolveFrontierPolicy({ ...options, frontierFlags: prev, frameTimeMs: frameCeilingMs + 0.01 });
      assert.equal(policy.shed, key);
      assert.deepEqual(policy.frontierFlags, { ...prev, [key]: false });
      assert.ok(policy.depthCorrectness && policy.waterlineContact);
      assert.ok(policy.frontierFlags.surfaceDepth && policy.frontierFlags.waterlineContact);
    }
  }
  const webgpu = { backend: 'webgpu' };
  assert.equal(resolveFrontierPolicy(webgpu).frontierFlags.gi, false);
  assert.equal(resolveFrontierPolicy({ ...webgpu, frontierFlags: { gi: true }, giEvidencePromoted: false }).frontierFlags.gi, false);
  assert.equal(resolveFrontierPolicy({ ...webgpu, frontierFlags: { giPilot: true } }).frontierFlags.gi, true);
  assert.equal(resolveFrontierPolicy({ ...webgpu, frontierFlags: { gi: false, giPilot: true } }).frontierFlags.gi, false);
  for (const backend of ['canvas', 'webgl']) {
    assert.equal(resolveFrontierPolicy({ backend, giEvidencePromoted: true }).frontierFlags.gi, false);
  }
  assert.equal(resolveFrontierPolicy({ ...webgpu, qualityTier: 'REDUCED', giEvidencePromoted: true }).frontierFlags.gi, false);
  assert.equal(resolveFrontierPolicy({ ...webgpu, reducedMotion: true }).frontierFlags.mirrorCadence, false);
});

test('Frontier keeps its features through brief GPU spikes and sheds them in a sustained overload', async () => {
  const { GpuWorldRendererWebGPU } = await import('../../claudeville/src/presentation/character-mode/gpu/GpuWorldRendererWebGPU.js');
  const world = Object.assign(Object.create(GpuWorldRendererWebGPU.prototype), {
    frontierConfig: { enabled: true, mirror: false, ripples: false, surfaceDepth: true, wind: false, shafts: true, gi: false },
    _frontierPasses: new Map([['surfaceDepth', { ready: true }], ['shafts', { ready: true }]]),
    _frontierFormat: null, _frontierMask: 4, _frontierWindow: 0, qualityLadder: { getLevel: () => 0 }, width: 1920,
  });
  const window = sample => {
    for (let i = 0; i < 30; i++) world._recordFrameTimerSample(sample(i));
    world._prepareFrontier(null, {});
    return world._frontierPolicy;
  };
  for (let i = 0; i < 6; i++) {
    const { shed, frontierFlags } = window(n => n % 6 === 0 ? 14 : 5);
    assert.ok(world.gpuMsP95 > 8.5, 'the spikes reach the p95');
    assert.equal(shed, null);
    assert.ok(frontierFlags.shafts && frontierFlags.mirrorCadence && frontierFlags.windRippleDensity);
  }
  assert.deepEqual(['shafts', 'mirrorCadence', 'windRippleDensity', null], [0, 1, 2, 3].map(() => window(n => n % 6 === 0 ? 5 : 11).shed));
  assert.equal(world._frontierMask, 4, 'shafts leave the frame');
  // The load passes: a calm stretch brings the features back, and each new shed doubles the wait.
  const calmWindows = () => {
    for (let n = 1; n <= 40; n++) if (window(() => 4).frontierFlags.shafts) return n;
    return Infinity;
  };
  const wait = calmWindows();
  assert.ok(wait >= 4 && wait <= 10, `back after ${wait} calm windows`);
  assert.ok(world._frontierPolicy.frontierFlags.mirrorCadence && world._frontierPolicy.frontierFlags.windRippleDensity);
  assert.equal(world._frontierMask, 20);
  assert.equal(window(() => 11).shed, 'shafts');
  for (let i = 0; i < 40; i++) assert.equal(window(() => 7).frontierFlags.shafts, false, 'near the ceiling is not calm');
  assert.ok(calmWindows() >= wait * 2 - 1);
});

test('stable GPU batches merge only consecutive compatible records', () => {
  const imageA = { width: 16, height: 16 };
  const imageB = { width: 16, height: 16 };
  const records = [
    { source: imageA, textureKey: 'a', x: 0, y: 0, width: 16, height: 16 },
    { source: imageA, textureKey: 'a', x: 16, y: 0, width: 16, height: 16 },
    { source: imageB, textureKey: 'b', x: 32, y: 0, width: 16, height: 16 },
    { source: imageA, textureKey: 'a', x: 48, y: 0, width: 16, height: 16 },
  ];
  const batches = buildStableGpuBatches(records);
  assert.deepEqual(batches.map(batch => batch.records.length), [2, 1, 1]);
  assert.deepEqual(batches.flatMap(batch => batch.records.map(record => record.x)), [0, 16, 32, 48]);
});

test('material ids and light admission are deterministic', () => {
  assert.equal(materialClassId('water'), GPU_MATERIAL_CLASSES.water);
  assert.equal(materialClassId('unknown'), GPU_MATERIAL_CLASSES.default);
  const admitted = clampGpuLights([
    { id: 'b', x: 1, y: 1, priority: 1, intensity: 2 },
    { id: 'a', x: 1, y: 1, priority: 2, intensity: 1 },
    { id: 'invalid', x: Number.NaN, y: 1, priority: 99 },
  ], 1);
  assert.equal(admitted.length, 1);
  assert.equal(admitted[0].id, 'a');
});

test('the moon brightens the night grade and never relights the day', () => {
  const night = moonFill => evaluateGrade({ minuteOfDay: 23 * 60, moonFill });
  const dark = night(0);
  const half = night(0.4);
  const moonlit = night(0.95);
  assert.ok(dark.exposure < half.exposure && half.exposure < moonlit.exposure);
  // A dark storm night still has to be readable ground, not a black screen.
  const stormNight = evaluateGrade({ minuteOfDay: 2 * 60, moonFill: 0, weather: { type: 'storm', intensity: 1, cloudCover: 1 } });
  assert.ok(stormNight.exposure >= GRADE_EXPOSURE_FLOOR);
  // Daylight ignores the moon entirely.
  assert.deepEqual(evaluateGrade({ minuteOfDay: 12 * 60, moonFill: 1 }), evaluateGrade({ minuteOfDay: 12 * 60, moonFill: 0 }));
});

test('L1-1: weather darkens the dusk and the night once, not twice', () => {
  const luma = rgb => rgb[0] * 0.2126 + rgb[1] * 0.7152 + rgb[2] * 0.0722;
  const storm = { type: 'storm', intensity: 0.9, cloudCover: 0.97 };
  const clear = { type: 'clear', intensity: 0.18, cloudCover: 0.08 };
  const ambient = (minute, weather) => luma(evaluateGrade({ minuteOfDay: minute, moonFill: 0, weather }).ambientTint);
  // The user's frame (storm at 19:15) and a storm night stay one course under
  // the clear sky at the same minute, never several.
  for (const minute of [19 * 60 + 15, 20 * 60 + 30, 23 * 60, 2 * 60]) {
    const ratio = ambient(minute, storm) / ambient(minute, clear);
    assert.ok(ratio >= 0.8 && ratio < 1, `storm/clear ambient at ${minute} min: ${ratio.toFixed(3)}`);
  }
  // NE P2.1 — with night gamma 1.10, storm gamma flattening is halved again at
  // night so a storm night never renders brighter than a clear night.
  const midtones = [[0.34, 0.46, 0.22], [0.58, 0.55, 0.50], [0.30, 0.36, 0.46]];
  for (const minute of [22 * 60, 2 * 60]) {
    const clearNight = evaluateGrade({ minuteOfDay: minute, moonFill: 0, weather: clear });
    const stormNight = evaluateGrade({ minuteOfDay: minute, moonFill: 0, weather: storm });
    assert.ok(stormNight.gamma[0] > 1.07, `storm night gamma ${stormNight.gamma[0].toFixed(4)} keeps mid-curve`);
    for (const rgb of midtones) {
      assert.ok(
        luma(applyGradeToRgb(rgb, stormNight)) < luma(applyGradeToRgb(rgb, clearNight)),
        `storm night never brighter than clear at ${minute} min`,
      );
    }
  }
  // A storm noon is still darker than a clear noon, but no longer darker
  // than a clear midnight.
  assert.ok(ambient(12 * 60 + 30, storm) < ambient(12 * 60 + 30, clear));
  assert.ok(ambient(12 * 60 + 30, storm) >= ambient(0, clear));
});

test('L1-2: pre-dawn is the tail of the night, never its darkest hour', () => {
  const luma = rgb => rgb[0] * 0.2126 + rgb[1] * 0.7152 + rgb[2] * 0.0722;
  const clear = { type: 'clear', intensity: 0.18, cloudCover: 0.08 };
  const ambient = minute => luma(evaluateGrade({ minuteOfDay: minute, moonFill: 0, weather: clear }).ambientTint);
  const deep = ambient(2 * 60);
  // From 22:00 to sunrise no minute falls more than one course (15 %, as a
  // storm sits under a clear sky) under the deep-night key; before L1-2 the
  // pre-dawn key sat at 0.72x.
  for (let minute = 22 * 60; minute < 30 * 60; minute += 10) {
    const ratio = ambient(minute % 1440) / deep;
    assert.ok(ratio >= 0.85, `ambient at ${minute % 1440} min is ${ratio.toFixed(3)}x deep night`);
  }
  // The ambient floor holds a storm pre-dawn and stays under every clear night.
  const storm = { type: 'storm', intensity: 1, cloudCover: 1 };
  assert.ok(luma(evaluateGrade({ minuteOfDay: 4 * 60 + 30, moonFill: 0, weather: storm }).ambientTint) >= GRADE_AMBIENT_FLOOR - 1e-6);
  assert.ok(ambient(4 * 60 + 30) > GRADE_AMBIENT_FLOOR);
});

test('the grade tells the time and the weather apart', () => {
  const at = (hour, weather = { type: 'clear', cloudCover: 0.08 }) => evaluateGrade({ minuteOfDay: hour * 60, weather });
  const noon = at(12);
  const night = at(22);
  // Representative world albedo: grass, stone, slate roof, water, timber.
  const albedo = [[0.34, 0.46, 0.22], [0.58, 0.55, 0.50], [0.30, 0.36, 0.46], [0.18, 0.32, 0.38], [0.48, 0.33, 0.20]];
  const graded = grade => albedo.map(rgb => applyGradeToRgb(rgb, grade));
  const meanSat = grade => graded(grade).reduce((sum, [r, g, b]) => {
    const max = Math.max(r, g, b);
    return sum + (max > 0 ? (max - Math.min(r, g, b)) / max : 0);
  }, 0) / albedo.length;
  const meanRedMinusBlue = grade => graded(grade).reduce((sum, [r, , b]) => sum + r - b, 0) / albedo.length;
  // Night is darker than noon but keeps colour: a moonlit blue, neither
  // black-and-white nor as colourful as day.
  assert.ok(night.exposure < noon.exposure * 0.8);
  const satRatio = meanSat(night) / meanSat(noon);
  assert.ok(satRatio >= 0.5 && satRatio <= 0.85, `night/noon saturation ${satRatio.toFixed(2)}`);
  assert.ok(meanRedMinusBlue(night) < meanRedMinusBlue(noon));
  // Golden hour is warmer than noon.
  const warmth = grade => grade.gain[0] * grade.highlightTint[0] - grade.gain[2] * grade.highlightTint[2];
  assert.ok(warmth(at(17)) > warmth(noon));
  // Rain and storm at noon are flatter and less colourful than clear, storm most.
  const rain = at(12, { type: 'rain', intensity: 0.8, cloudCover: 0.92 });
  const storm = at(12, { type: 'storm', intensity: 1, cloudCover: 1 });
  assert.ok(storm.saturation < rain.saturation && rain.saturation < noon.saturation);
  assert.ok(storm.sunBand === 0 && rain.sunBand === 0 && noon.sunBand === 1);
});

test('action-needed lights are recognised so the exposure budget can skip them', () => {
  assert.equal(isAttentionLight({ id: 'attention:waiting:a1' }), true);
  assert.equal(isAttentionLight({ attention: 'errored' }), true);
  assert.equal(isAttentionLight({ id: 'building.harbor.point.1.2' }), false);
});

test('local point lights disappear at noon and rise with darkness or weather beacons', () => {
  assert.equal(localLightPhaseForLighting({ ambientLight: 1, beaconIntensity: 0 }), 0);
  assert.equal(localLightPhaseForLighting({ ambientLight: 0.65, beaconIntensity: 0.2 }), 0.35);
  assert.equal(localLightPhaseForLighting({ ambientLight: 0.9, beaconIntensity: 0.42 }), 0.42);
  assert.equal(localLightPhaseForLighting({ ambientLight: 0, beaconIntensity: 1 }), 1);
});

test('scene builder preserves terrain-first and painter-order records', () => {
  const terrain = { width: 64, height: 32 };
  const building = { width: 20, height: 30 };
  const renderer = {
    terrainCacheKey: 'summer',
    _getTerrainCache: () => ({ canvas: terrain, bounds: { x: -10, y: -5, w: 64, h: 32 } }),
    assets: {
      assetVersion: 'v1',
      get: id => id === 'building.command' ? building : null,
      getDims: () => ({ w: 20, h: 30 }),
      getAnchor: () => [10, 25],
    },
    buildingRenderer: { _workTierFor: () => 'occupied' },
    camera: { zoom: 1 },
  };
  const records = buildGpuWorldRecords(renderer, {
    drawables: [{
      kind: 'building',
      payload: {
        kind: 'building',
        building: { type: 'command' },
        entry: { id: 'building.command' },
        wx: 100,
        wy: 80,
      },
    }],
  });
  assert.equal(records.length, 2);
  assert.equal(records[0].id, 'terrain:static');
  assert.equal(records[1].id, 'building.command:building');
  assert.equal(records[1].x, 90);
  assert.equal(records[1].y, 55);
});

test('scene material inference follows semantic sprite identity', () => {
  assert.equal(gpuMaterialNameForBuilding('harbor'), 'stone');
  assert.equal(gpuMaterialNameForBuilding('taskboard'), 'timber');
  assert.equal(gpuMaterialNameForBuilding('portal'), 'stone');
  assert.equal(gpuMaterialNameForBuilding('harbor', { materialClass: 'timber' }), 'timber');
  assert.equal(gpuMaterialNameForProp({ id: 'veg.tree.oak.large' }), 'foliage');
  assert.equal(gpuMaterialNameForProp({ id: 'prop.runeBrazier' }), 'fire');
});

test('FP-9: a recent no-adapter outcome on the same browser skips the default WebGPU probe only', () => {
  const chrome = { chromium: true, gpu: true, softwareRaster: false };
  assert.equal(shouldProbeWebGpu('', { ...chrome, knownNoAdapter: true }), false);
  assert.equal(shouldProbeWebGpu('?renderer=webgpu', { ...chrome, knownNoAdapter: true }), true);
  assert.equal(shouldProbeWebGpu('', { ...chrome, knownNoAdapter: false }), true);
  const now = 1_000_000_000_000;
  const record = { v: 2, webgpu: 'no-adapter', ua: 'Chrome/153', at: now - 1000 };
  assert.equal(webGpuOutcomeSkipsProbe(record, { ua: 'Chrome/153', now }), true);
  assert.equal(webGpuOutcomeSkipsProbe(record, { ua: 'Chrome/154', now }), false, 'a browser update probes again');
  assert.equal(webGpuOutcomeSkipsProbe({ ...record, at: now - WEBGPU_NO_ADAPTER_RECHECK_MS }, { ua: 'Chrome/153', now }), false, 'six hours later probes again');
  assert.equal(webGpuOutcomeSkipsProbe({ ...record, at: now + 5000 }, { ua: 'Chrome/153', now }), false, 'a clock step back probes again');
  assert.equal(webGpuOutcomeSkipsProbe({ ...record, webgpu: 'ready' }, { ua: 'Chrome/153', now }), false);
  assert.equal(webGpuOutcomeSkipsProbe(null, { ua: 'Chrome/153', now }), false);
  assert.equal(webGpuOutcomeSkipsProbe(record, { userAgent: 'Chrome/153', now }), true, 'userAgent names the same input');
  assert.equal(webGpuOutcomeSkipsProbe(record, { userAgent: 'Chrome/154', now }), false);
  assert.equal(webGpuOutcomeSkipsProbe(record, { ua: 'Chrome/154', userAgent: 'Chrome/153', now }), false, 'ua wins');
  for (const options of [{}, { ua: null }, { userAgent: null }, { userAgent: undefined }]) {
    assert.equal(webGpuOutcomeSkipsProbe({ ...record, ua: '' }, { ...options, now }), true, 'a missing agent is the empty string the store writes');
    assert.equal(webGpuOutcomeSkipsProbe({ ...record, ua: 'null' }, { ...options, now }), false);
  }
  assert.equal(WEBGPU_NO_ADAPTER_RECHECK_MS, 6 * 60 * 60 * 1000);
  const { v: _version, ...legacy } = record;
  assert.equal(webGpuOutcomeSkipsProbe(legacy, { ua: 'Chrome/153', now }), false, 'a record from before v2 is ignored');
  assert.equal(webGpuOutcomeSkipsProbe(record, { ua: 'Chrome/153', now, everReady: true }), false, 'WebGPU presented here before');
  const minutes = 60 * 1000;
  assert.equal(webGpuOutcomeSkipsProbe(record, { ua: 'Chrome/153', now, crashReloadAt: now - 9 * minutes }), false, 'the GPU process just crashed');
  assert.equal(webGpuOutcomeSkipsProbe(record, { ua: 'Chrome/153', now, crashReloadAt: now - 10 * minutes }), true, 'an old crash explains nothing');
});
