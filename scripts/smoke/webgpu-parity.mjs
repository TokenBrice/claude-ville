#!/usr/bin/env node
// Wave 10 (10.1 Stage A) — the WebGPU parity gate (webgpu contract §5).
//
// One page, two backends, one frozen frame context: for each scenario case
// the app boots on an isolated server with the resident WebGL2 world, is
// pinned (Auto camera off, fixed hour and weather, scenario camera tile, tier
// zoom; DPR != 1 sizes as a flight frame unless --scaled), settles, and its loop is stopped.
// The last resident frame context (`renderer._gpuRenderContext`: records,
// camera, feed, particles, marks) is frozen — canvas record sources, the
// shade texture's bytes and particles copied — and rendered by two fresh renderers built in
// the page at the app's backing size — `GpuWorldRenderer` on a WebGL2 canvas
// and `GpuWorldRendererWebGPU` on a WebGPU canvas — with the quality ladder
// forced to FULL, and both are read back through `debugCaptureTargets()`
// (scene, composite, emission; top-left rows, RGBA8). The WebGL2 reference is
// rendered twice around the WebGPU frame; a reference that is not self-stable
// fails the case.
//
// Metric (§5.2): per pixel d = max over RGBA of |webgl - webgpu| (8-bit), so a
// pixel is within 1 LSB only when every channel is. Reported per target:
// share(d <= 1), share(d == 0), maxAbsDiff, a histogram, the 100 worst pixels
// and the `rimTier` bucket (pixels a record samples from a source texel with
// 0 < a < 255, from the frame's own records, 1-px dilated). Pass: share(d<=1)
// >= 0.999 on the composite of every case; a failure whose > 1 LSB pixels all
// sit in rimTier is `P1-limited` (still a failure). A required emission
// target passes on the same share and never differs by more than 2 LSB
// (VQ-6: it is not presented, it feeds the bloom chain whose result the
// composite gate already holds). A missing backend, method
// or target is `n/a`, never a crash. No shader-source assertions, no per-pass
// timing assertions, no tolerance flag.
//
// Also: the device-loss check (§5.4: `device.destroy()`, isActive() false
// within a frame, the app hands over to a fresh WebGL2 world, `deviceLost`
// carries a reason; on a harness-built renderer the frame after
// `_rebuildDevice()` matches the frame before; EN-10: the handover counts no
// frame failure and the WebGL2 world it lands on draws the frozen frame
// exactly as a fresh renderer), the WebGL2 context-loss check (EN-10, on
// ?renderer=webgl: `WEBGL_lose_context` takes the world inactive, the loop
// counts no frame failure, `restoreContext()` brings the same world back and
// it draws the frozen frame exactly as a fresh renderer), and `--burst`: the
// gpu-burst FULL comparison at 1680 and 4880 per backend with the host load
// recorded (a receipt only on a quiet host, load < 4).
//
// Exit: 0 every case measured and passing (and device loss passing when run),
// 1 any failure, 2 nothing failed but something was n/a (not a gate pass).
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { launchChromium } from './support/chromium.mjs';
import { BENCH_WEATHER, GPU_LAUNCH_ARGS, resolveServer } from './support/world-bench.mjs';
import { bucketAttributionDiffs, decodeAttributionBuffer } from '../visual/attribution.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const GPU_BURST = path.join(ROOT, 'scripts', 'world', 'gpu-burst.mjs');
const PASS_SHARE = 0.999;
// Different sampling grids change sub-texel lighting and bloom, especially
// at night. Gate the full composite separately from exact unlit geometry
// and the stricter same-grid cross-backend comparison.
const NATIVE_REPLAY_SHARE = 0.95;
const STRICT_PASS_SHARE = 0.9999;
const MAX_UNCLASSIFIED_NON_RIM_OVER1 = 10;
const QUIET_LOAD = 4;
const FLIGHT_ZOOM = 1.37;
const TARGETS = ['composite', 'scene', 'emission'];

/**
 * Ingest an optional record-ID attribution buffer (`r32uint` or `rgba8`)
 * alongside a per-pixel diff array and classify >1 LSB non-rim pixels into
 * explained (known boundary shaderTag) vs unclassified buckets (Spec 03 §3.3).
 */
export function summarizeParityAttribution({
  pixelD,
  attribution,
  attributionFormat = 'auto',
  records = [],
  rimMask = null,
  width,
  height,
  shareLe1 = 1,
  strict = false,
}) {
  if (!attribution) {
    if (!strict) return null;
    return {
      missingAttribution: true,
      classifiedNonRimOver1: 0,
      unclassifiedNonRimOver1: null,
      rimOver1: null,
      over1Total: null,
      byTag: {},
      byRegion: {},
      byRecord: {},
      strictThresholds: { shareLe1: STRICT_PASS_SHARE, maxUnclassifiedNonRimOver1: MAX_UNCLASSIFIED_NON_RIM_OVER1 },
      strictPass: false,
      enforced: true,
      reason: 'missing attribution buffer under --strict-attribution',
    };
  }
  if (!pixelD || !width || !height) {
    if (!strict) return null;
    return {
      missingAttribution: false,
      classifiedNonRimOver1: 0,
      unclassifiedNonRimOver1: null,
      rimOver1: null,
      over1Total: null,
      byTag: {},
      byRegion: {},
      byRecord: {},
      strictThresholds: { shareLe1: STRICT_PASS_SHARE, maxUnclassifiedNonRimOver1: MAX_UNCLASSIFIED_NON_RIM_OVER1 },
      strictPass: false,
      enforced: true,
      reason: 'invalid diff buffer or dimensions under --strict-attribution',
    };
  }
  const words = decodeAttributionBuffer(attribution, width, height, attributionFormat);
  const buckets = bucketAttributionDiffs({
    pixelD,
    attribution: words,
    attributionFormat: 'r32uint',
    records,
    rimMask,
    width,
    height,
  });
  const strictPass = shareLe1 >= STRICT_PASS_SHARE && buckets.unclassifiedNonRimOver1 <= MAX_UNCLASSIFIED_NON_RIM_OVER1;
  return {
    missingAttribution: false,
    classifiedNonRimOver1: buckets.explainedNonRimOver1,
    unclassifiedNonRimOver1: buckets.unclassifiedNonRimOver1,
    rimOver1: buckets.rimOver1,
    over1Total: buckets.over1Total,
    byTag: buckets.byTag,
    byRegion: buckets.byRegion,
    byRecord: buckets.byRecord,
    strictThresholds: { shareLe1: STRICT_PASS_SHARE, maxUnclassifiedNonRimOver1: MAX_UNCLASSIFIED_NON_RIM_OVER1 },
    strictPass,
    enforced: Boolean(strict),
    reason: strictPass
      ? null
      : (shareLe1 < STRICT_PASS_SHARE
        ? `shareLe1 ${shareLe1} < ${STRICT_PASS_SHARE}`
        : `unclassifiedNonRimOver1 ${buckets.unclassifiedNonRimOver1} > ${MAX_UNCLASSIFIED_NON_RIM_OVER1}`),
  };
}

/**
 * Apply attribution summary & `--strict-attribution` enforcement to a composite
 * parity target result. Under `strict=true`, a missing attribution buffer FAILS
 * loudly (never silently skips), and BOTH `shareLe1 >= 0.9999` AND
 * `unclassifiedNonRimOver1 <= 10` are required.
 */
export function applyStrictAttributionPolicy(compositeTarget, attributionPayload, {
  width = 0,
  height = 0,
  strict = false,
} = {}) {
  if (!compositeTarget || compositeTarget.status === 'n/a') return null;
  if (!attributionPayload) {
    if (!strict) return null;
    const summary = summarizeParityAttribution({
      pixelD: null,
      attribution: null,
      width,
      height,
      shareLe1: compositeTarget.shareLe1,
      strict: true,
    });
    compositeTarget.attribution = summary;
    compositeTarget.status = 'fail';
    compositeTarget.verdict = 'fail';
    compositeTarget.reason = summary.reason;
    return summary;
  }
  const attrSummary = summarizeParityAttribution({
    pixelD: Buffer.isBuffer(attributionPayload.pixelD) || attributionPayload.pixelD instanceof Uint8Array
      ? attributionPayload.pixelD
      : Buffer.from(attributionPayload.pixelDBase64, 'base64'),
    attribution: Buffer.isBuffer(attributionPayload.attribution) || attributionPayload.attribution instanceof Uint8Array || attributionPayload.attribution instanceof Uint32Array
      ? attributionPayload.attribution
      : Buffer.from(attributionPayload.attributionBase64, 'base64'),
    attributionFormat: attributionPayload.format || 'auto',
    records: attributionPayload.records || [],
    rimMask: attributionPayload.rimMask
      ? attributionPayload.rimMask
      : (attributionPayload.rimBase64 ? Buffer.from(attributionPayload.rimBase64, 'base64') : null),
    width,
    height,
    shareLe1: compositeTarget.shareLe1,
    strict,
  });
  if (attrSummary) {
    compositeTarget.attribution = attrSummary;
    if (strict && !attrSummary.strictPass) {
      compositeTarget.status = 'fail';
      compositeTarget.verdict = 'fail';
      compositeTarget.reason = attrSummary.reason;
    }
  }
  return attrSummary;
}

// §5.3 scenario matrix. `zoom` is a camera tier (Camera.tierZoom); the camera
// centres on the scenario's own `metadata.camera.centerTile`.
// Weather-transition frames (a clear -> rain crossfade, AuditWGPU #7): the
// motion audit's ramp at progress p, frozen at intermediate cloud cover so
// every cloud course (and the sea's sunlit course) has edges on screen.
const transitionWeather = p => Object.freeze({
  type: p < 0.5 ? 'clear' : 'rain', previousType: 'clear', nextType: 'rain', transitionProgress: p,
  intensity: 0.82 * p, precipitation: 0.9 * p, cloudCover: 0.08 + 0.84 * p, fog: 0.16 * p, windX: -0.4 * p,
});
export const WEATHER = {
  ...BENCH_WEATHER,
  golden: BENCH_WEATHER.clear,
  'clear-rain-35': transitionWeather(0.35),
  'clear-rain-50': transitionWeather(0.5),
  // MS-1 — fog weather (the low mist, or with `--look=ms1:0` the banks).
  fog: Object.freeze({ type: 'fog', intensity: 0.85, precipitation: 0, fog: 0.89, cloudCover: 0.6, windX: 0.1 }),
  // SEA-1 — a partly cloudy morning: cloud courses on land and sea, sunlit water.
  partly: Object.freeze({ type: 'partly-cloudy', intensity: 0.5, precipitation: 0, fog: 0.02, cloudCover: 0.41, windX: 0.5 }),
  // SEA-3 — a fresh wind: whitecap streak rows.
  windy: Object.freeze({ type: 'partly-cloudy', intensity: 0.5, precipitation: 0, fog: 0.02, cloudCover: 0.41, windX: 1.0 }),
  // GW-1 / GW-2 — a clear night after a day of rain: `knots` pins the
  // ground history (setTimelineKnots), so wetness and puddles are real.
  'wet-night': Object.freeze({ type: 'clear', intensity: 0, precipitation: 0, fog: 0, cloudCover: 0.1, windX: 0.2,
    knots: Object.freeze([{ minute: 0, type: 'rain' }, { minute: 1260, type: 'rain' }, { minute: 1275, type: 'clear' }, { minute: 1435, type: 'clear' }]) }),
};
// `--look=id:value,...` — LookStrengths overrides set in the page before posing.
let LOOK_OVERRIDES = {};
export const PARITY_SCENARIOS = Object.freeze([
  { n: 1, id: 'readme-noon', scenario: 'readme-showcase', hour: 12, weather: 'clear', zoom: 2, why: 'reference daylight frame' },
  { n: 2, id: 'readme-night', scenario: 'readme-showcase', hour: 22, weather: 'clear', zoom: 3, why: 'full night composition' },
  { n: 3, id: 'midnight-oil', scenario: 'midnight-oil', hour: 22, weather: 'clear', zoom: 2, why: 'night emitters and windows' },
  { n: 4, id: 'storm-night', scenario: 'storm-night-reduced-motion', hour: 22, weather: 'storm', zoom: 2, reducedMotion: true, why: 'storm courses, water mood, static frame' },
  { n: 5, id: 'harbor-blue', scenario: 'git-harbor', hour: 19.75, weather: 'clear', zoom: 1, why: 'water, open-sea handover, ships' },
  { n: 6, id: 'dense-100-noon', scenario: 'dense-100-agents', hour: 12, weather: 'clear', zoom: 1, why: 'batch and page stress' },
  { n: 7, id: 'dense-100-night', scenario: 'dense-100-agents', hour: 22, weather: 'clear', zoom: 1, why: 'lights and clusters' },
  { n: 8, id: 'failed-push-golden', scenario: 'failed-push', hour: 18, weather: 'golden', zoom: 2, why: 'sun key, cast path, effects' },
  { n: 9, id: 'many-waiting-night', scenario: 'many-waiting', hour: 22, weather: 'clear', zoom: 2, why: 'attention lights and T1 marks' },
  { n: 10, id: 'release-morning', scenario: 'release-parade', hour: 9, weather: 'clear', zoom: 2, why: 'second daytime grade' },
  { n: 11, id: 'transition-partly', scenario: 'readme-showcase', hour: 14, weather: 'clear-rain-35', zoom: 1, why: 'clear -> rain at cover 0.37: cloud and sunlit course edges' },
  { n: 12, id: 'transition-mid', scenario: 'readme-showcase', hour: 14, weather: 'clear-rain-50', zoom: 1, why: 'clear -> rain at cover 0.50: rain-side courses mid-crossfade' },
  { n: 13, id: 'fog-dawn', scenario: 'readme-showcase', hour: 7.8, weather: 'fog', zoom: 1, why: 'fog in frame: the MS-1 low mist, or banks and veil with --look=ms1:0' },
  { n: 14, id: 'partly-sea', scenario: 'readme-showcase', hour: 10.5, weather: 'partly', zoom: 1, why: 'daytime partly cloudy sea and land: cloud courses, sunlit water (SEA-1)' },
  { n: 15, id: 'windy-sea', scenario: 'readme-showcase', hour: 10.5, weather: 'windy', zoom: 2, why: 'a fresh wind on the sea: whitecap streaks and the sky on lit water (SEA-3 / SEA-2)' },
  { n: 16, id: 'rain-noon', scenario: 'readme-showcase', hour: 14, weather: 'rain', zoom: 2, date: '2026-07-15', why: 'rain in frame: the RN-1 world streaks and splashes, depth-sorted' },
  { n: 17, id: 'wet-night', scenario: 'readme-showcase', hour: 21.6, weather: 'wet-night', zoom: 2, date: '2026-07-15', why: 'a clear night after rain, real wetness and puddles: GW-1 wet ground and GW-2 lamp mirrors' },
  { n: 18, id: 'fog-night', scenario: 'readme-showcase', hour: 22, weather: 'fog', zoom: 2, why: 'a foggy night: lamps in the low mist (MS-1 / MS-2 halos, NL-4 lanterns)' },
]);

// Viewports whose World backing is the plan's gate sizes (1680x1032,
// 4880x1392) plus the XDR geometry (fractional k, fat pixels).
const DEFAULT_SIZES = '1920x1080,5120x1440,1512x982@2';

function usage() {
  console.log(`Usage: node scripts/smoke/webgpu-parity.mjs [options]

Options:
  --scenarios=<list>      Matrix numbers or ids (default: all ${PARITY_SCENARIOS.length}): ${PARITY_SCENARIOS.map(s => `${s.n}=${s.id}`).join(', ')}
  --sizes=<list>          Viewports WIDTHxHEIGHT[@DPR] (default: ${DEFAULT_SIZES})
  --case=<spec>           Ad-hoc case(s) scenario:hour:weather:zoom[:reduced], comma separated,
                          e.g. git-harbor:12:clear:1,git-harbor:15:storm:1 (replaces the matrix
                          unless --scenarios is also given); weather ${Object.keys(WEATHER).join('|')}
  --settle-seconds=<n>    Wait after posing before freezing (default: 4)
  --out=<dir>             Report directory (default: output/webgpu-parity/<timestamp>)
  --url=<url>             Existing ClaudeVille server (default: an isolated server)
  --look=<id:value,...>   LookStrengths overrides set in the page before posing (e.g. ms1:1)
  --scaled                Gate settled integer FX views against native replay (including DPR 2)
  --no-device-loss        Skip the device-loss and WebGL context-loss checks
  --burst                 Also run gpu-burst FULL (level 0) per backend at 1680 and 4880
  --strict-attribution    Require attribution buffer (fail if missing/null) and enforce shareLe1 >= 0.9999 and <= 10 unclassified non-rim >1 LSB px
  --no-images             Skip the frame/diff PNGs
  --headed                Show the Chromium window
  --help                  Print this help

Writes <out>/report.json and per case <case>/{webgl,webgpu,diff-<target>}.png.
Exit 0 = every case measured and passing; 1 = a failure; 2 = no failure but n/a present.`);
}

export function parseArgs(argv) {
  const options = {
    scenarios: null,
    cases: [],
    sizes: parseSizes(DEFAULT_SIZES),
    settleSeconds: 4,
    out: null,
    url: null,
    scaled: false,
    deviceLoss: true,
    burst: false,
    strictAttribution: false,
    images: true,
    headed: false,
  };
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    if (arg === '--help') { usage(); process.exit(0); }
    if (arg === '--headed') { options.headed = true; continue; }
    if (arg === '--scaled') { options.scaled = true; continue; }
    if (arg === '--burst') { options.burst = true; continue; }
    if (arg === '--strict-attribution') { options.strictAttribution = true; continue; }
    if (arg === '--no-device-loss') { options.deviceLoss = false; continue; }
    if (arg === '--no-images') { options.images = false; continue; }
    const [flag, inline] = arg.split('=', 2);
    const value = inline ?? argv[++index];
    if (value == null || value === '') throw new Error(`Missing value for ${flag}`);
    switch (flag) {
      case '--scenarios': options.scenarios = parseScenarios(value); break;
      case '--case': options.cases.push(...parseCases(value)); break;
      case '--sizes': options.sizes = parseSizes(value); break;
      case '--settle-seconds': options.settleSeconds = Number(value); break;
      case '--out': options.out = value; break;
      case '--url': options.url = value; break;
      case '--look':
        for (const pair of value.split(',')) {
          const [id, strength] = pair.split(':');
          if (!id || !Number.isFinite(Number(strength))) throw new Error(`look must be id:value, received ${pair}`);
          LOOK_OVERRIDES[id] = Number(strength);
        }
        break;
      default: throw new Error(`Unknown argument: ${arg}`);
    }
  }
  if (!(options.settleSeconds >= 0)) throw new Error('settle seconds must be zero or positive');
  options.scenarios = [...(options.scenarios || (options.cases.length ? [] : PARITY_SCENARIOS)), ...options.cases];
  if (options.scaled) {
    options.sizes = options.sizes.filter(size => Number.isInteger(size.dpr) && size.dpr >= 1)
      .map(size => ({ ...size, flight: null }));
    options.scenarios = options.scenarios.filter(item => Number.isInteger(item.zoom) && item.zoom >= 2);
    if (!options.sizes.length || !options.scenarios.length) throw new Error('--scaled needs an integer zoom >= 2 and a positive integer DPR');
  }
  return options;
}

function parseScenarios(value) {
  if (value === 'all') return PARITY_SCENARIOS;
  return String(value).split(',').map(item => item.trim()).filter(Boolean).map((item) => {
    const match = PARITY_SCENARIOS.find(s => String(s.n) === item || s.id === item);
    if (!match) throw new Error(`unknown scenario ${item}`);
    return match;
  });
}

function parseCases(value) {
  return String(value).split(',').map(item => item.trim()).filter(Boolean).map((item) => {
    const [scenario, hourText, weather = 'clear', zoomText = '1', reduced] = item.split(':');
    const hour = Number(hourText);
    const zoom = Number(zoomText);
    if (!scenario || !Number.isFinite(hour) || hour < 0 || hour >= 24) throw new Error(`case must be scenario:hour:weather:zoom, received ${item}`);
    if (!WEATHER[weather]) throw new Error(`case weather must be one of ${Object.keys(WEATHER).join(',')}: ${item}`);
    if (!(zoom > 0)) throw new Error(`case zoom must be a positive tier: ${item}`);
    return {
      n: `case:${item}`, id: `${scenario}-h${String(hour).replace('.', 'p')}-${weather}-z${zoom}${reduced ? '-reduced' : ''}`,
      scenario, hour, weather, zoom, reducedMotion: reduced === 'reduced', why: 'ad-hoc --case',
    };
  });
}

function parseSizes(value) {
  return String(value).split(',').map(item => item.trim()).filter(Boolean).map((item) => {
    const match = /^(\d+)x(\d+)(?:@(\d+(?:\.\d+)?))?$/.exec(item);
    if (!match) throw new Error(`size must be WIDTHxHEIGHT[@DPR], received ${item}`);
    const dpr = Number(match[3] || 1);
    // Off DPR 1 the case is a flight frame (k = FLIGHT_ZOOM x dpr, fractional,
    // sub-pixel offset): the XDR geometry where the fat-pixel path samples.
    return { width: Number(match[1]), height: Number(match[2]), dpr, flight: dpr !== 1 ? FLIGHT_ZOOM : null, label: item };
  });
}

// ---------------------------------------------------------------------------
// In-page helpers (serialized into the page; no Node scope).
function installParityHelpers() {
  const GPU = '/src/presentation/character-mode/gpu/';
  const T = window.__webgpuParity = {};
  // VQ-6 — the emission ceiling: the measured worst is 2 LSB (the WebGPU and
  // WebGL2 emission targets round 1-2 LSB apart on lit night frames, and
  // every such composite passes); a real emitter drift moves whole lamps by
  // far more.
  const EMISSION_MAX_LSB = 2;

  const toBase64 = async (blob) => {
    const bytes = new Uint8Array(await blob.arrayBuffer());
    let text = '';
    for (let i = 0; i < bytes.length; i += 0x8000) text += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    return btoa(text);
  };
  // Premultiplied bytes shown over black (alpha forced opaque).
  T.png = async (rgba, width, height) => {
    const canvas = new OffscreenCanvas(width, height);
    const image = new ImageData(width, height);
    image.data.set(rgba);
    for (let i = 3; i < image.data.length; i += 4) image.data[i] = 255;
    canvas.getContext('2d').putImageData(image, 0, 0);
    return toBase64(await canvas.convertToBlob({ type: 'image/png' }));
  };

  T.pose = async ({ scenario, hour, weather, zoom, flight, looks }) => {
    const r = window.__claudeVilleApp.renderer;
    if (looks && Object.keys(looks).length) {
      const L = await import('/src/presentation/character-mode/LookStrengths.js');
      for (const [id, strength] of Object.entries(looks)) L.setLookStrength(id, strength);
    }
    r._startLoop?.();
    // B.2 releases the terrain bake's CPU canvas once the app's own GPU world
    // holds it (a GPU-resident stand-in keys the record), which a fresh
    // renderer cannot sample: keep the canvas for this page (same pixels).
    if (typeof r.dropTerrainResident === 'function' && r.releaseTerrainCanvas !== null) {
      r.dropTerrainResident();
      r.releaseTerrainCanvas = null;
    }
    r.cameraDirector?.setAutoMode?.(false);
    const atmosphere = r.atmosphereState || window.__claudeVilleAtmosphere;
    atmosphere?.setTimelineMode?.('fixed');
    atmosphere?.setHour?.(hour);
    if (weather?.knots) atmosphere?.setTimelineKnots?.(weather.knots);
    atmosphere?.setWeather?.(weather);
    const camera = r.camera;
    camera.abortDirectorGlide?.();
    camera.noteUserInput?.();
    const { tileToWorld } = await import('/src/presentation/character-mode/Projection.js');
    const { getWorldScenario } = await import('/src/presentation/character-mode/__simfixture__/WorldScenarios.js');
    const meta = getWorldScenario(scenario);
    const tile = meta?.metadata?.camera?.centerTile || { tileX: 20, tileY: 20 };
    const point = tileToWorld({ tileX: tile.tileX, tileY: tile.tileY });
    r.setCameraPose({ x: point.x, y: point.y, zoom: camera.tierZoom(zoom) });
    if (flight) {
      // A flight frame (4.6): a fractional zoom and a sub-pixel offset, so
      // k = zoom x dpr is fractional and the fat-pixel path samples.
      const centre = camera.currentCenterWorld();
      camera.zoom = flight;
      camera.x = camera._viewportWidth() / (2 * camera.zoom) - centre.x + 0.37 / (camera.zoom * camera._dpr());
      camera.y = camera._viewportHeight() / (2 * camera.zoom) - centre.y + 0.21 / (camera.zoom * camera._dpr());
    }
    r.gpuWorld?.qualityLadder?.setOverride?.(0);
    return {
      scenarioResolved: meta?.id || null,
      gpuWorldActive: r.gpuWorld?.isActive?.() === true,
      mode: r.worldRendererMode,
      x: camera.x, y: camera.y, zoom: camera.zoom,
      frames: r.gpuWorld?.frames ?? 0,
      dpr: window.devicePixelRatio,
      agents: r.agentSprites?.size ?? null,
      ladderLevel: r.gpuWorld?.qualityLadder?.getLevel?.() ?? null,
    };
  };

  const freezeParticles = (system) => {
    const frozen = Object.create(Object.getPrototypeOf(system));
    Object.assign(frozen, system);
    frozen.particles = system.particles.map(particle => Object.assign(Object.create(Object.getPrototypeOf(particle)), particle));
    // Its own order scratch and comparator: the live one closes over the
    // live system's particle array.
    frozen._gpuOrder = [];
    frozen._compareGpuOrder = null;
    return frozen;
  };

  // Record sources that are canvases can be repainted after the loop stops
  // (an animated prop's frame canvas, a deferred compose), so one renderer
  // would upload a different frame than the other: every canvas source is
  // copied once at freeze (same size, identity drawImage) and the frozen
  // records point at the copies. Decoded images and bitmaps are immutable.
  const snapshotSources = (records) => {
    const copies = new Map();
    const snap = (source) => {
      if (!source || !(source instanceof HTMLCanvasElement || (typeof OffscreenCanvas !== 'undefined' && source instanceof OffscreenCanvas))) return source;
      if (copies.has(source)) return copies.get(source);
      let copy = source;
      if (source.width > 0 && source.height > 0) {
        copy = document.createElement('canvas');
        copy.width = source.width;
        copy.height = source.height;
        const g = copy.getContext('2d');
        g.imageSmoothingEnabled = false;
        g.drawImage(source, 0, 0);
      }
      copies.set(source, copy);
      return copy;
    };
    const frozen = records.map((record) => {
      const out = { ...record };
      for (const key of ['source', 'image', 'materialSource', 'sidecar', 'emissiveSource', 'occluderSource']) {
        if (record[key]) out[key] = snap(record[key]);
      }
      for (const key of ['textureUpdates', 'materialTextureUpdates', 'emissiveTextureUpdates', 'occluderTextureUpdates']) {
        if (Array.isArray(record[key])) out[key] = record[key].map(update => ({ ...update, source: snap(update.source) }));
      }
      return out;
    });
    return { records: frozen, copies: copies.size };
  };

  T.freeze = ({ flight, id, date, looks = {} } = {}) => {
    const r = window.__claudeVilleApp.renderer;
    r._stopLoop();
    if (flight) {
      r.camera.latchGpuFrame();
      r.camera._gpuLatch.subPixel = true;
    }
    const ctx = r._gpuRenderContext;
    if (!ctx?.records?.length) throw new Error('no resident frame context to freeze');
    let effects;
    if (date) {
      const { atmosphere, puddles, wetness } = ctx.feed;
      const rainInstances = r.gpuWorld.rainInstances;
      const wetFieldBound = r.gpuWorld._puddles?.groundWeather[2] === 1 && r.gpuWorld._puddleActive;
      effects = { date: atmosphere.clock.localDate, rainInstances, wetFieldBound, wetness, puddles };
      if (effects.date !== date) throw new Error(`expected a frame on ${date}, got ${effects.date}`);
      if (id === 'rain-noon' && (looks.rn1 ?? 1) > 0 && !(rainInstances > 0)) {
        throw new Error('rain-noon has no world rain instances');
      }
      if (id === 'wet-night' && ((looks.gw1 ?? 1) > 0 || (looks.gw2 ?? 1) > 0)
          && !(wetFieldBound && wetness > 0 && puddles > 0)) {
        throw new Error('wet-night needs a bound weather field, wetness and puddles');
      }
    }
    const records = snapshotSources(ctx.records);
    const marks = ctx.marks ? snapshotSources(ctx.marks) : null;
    const sunShade = ctx.feed.sunShade;
    const shadeTexture = sunShade?.texture;
    T.frame = {
      forceFreshOutput: true,
      records: records.records,
      camera: ctx.camera,
      feed: {
        ...ctx.feed,
        sunShade: shadeTexture ? { ...sunShade, texture: { ...shadeTexture, data: shadeTexture.data.slice() } } : null,
      },
      // A frozen copy of the live particle system: the app loop (restarted
      // for the device-loss fallback) must not move the frame's particles.
      particles: ctx.particles ? freezeParticles(ctx.particles) : null,
      marks: marks?.records || null,
      sceneCommands: ctx.sceneCommands,
    };
    T.sourceCopies = records.copies + (marks?.copies || 0);
    T.fxView = r.gpuWorld.fxView ? { ...r.gpuWorld.fxView } : null;
    if (T.fxView) {
      const { nativeWidth, nativeHeight } = T.fxView;
      if (marks || r.overlayCanvas.width !== nativeWidth || r.overlayCanvas.height !== nativeHeight) {
        throw new Error('scaled frame must keep all marks on the native overlay');
      }
      T.overlay = r.overlayCtx.getImageData(0, 0, nativeWidth, nativeHeight).data;
    }
    T.width = r.gpuWorld.width;
    T.height = r.gpuWorld.height;
    return { backing: [T.width, T.height], fxView: T.fxView, records: T.frame.records.length, marks: T.frame.marks?.length || 0, sourceCopies: T.sourceCopies, effects };
  };

  const flipRows = (bytes, width, height) => {
    const row = width * 4;
    const out = new Uint8Array(bytes.length);
    for (let y = 0; y < height; y++) out.set(bytes.subarray((height - 1 - y) * row, (height - y) * row), y * row);
    return out;
  };
  // Harness readback for a WebGL2 renderer that has no debugCaptureTargets():
  // the presented frame and the scene target's two attachments, flipped to
  // top-left rows. Called in the render's own task (the drawing buffer is not
  // preserved across tasks).
  const glReadback = (renderer) => {
    if (!renderer.ensureFreshOutput()) return null;
    const gl = renderer.gl;
    const width = renderer.width;
    const height = renderer.height;
    const read = (framebuffer, buffer) => {
      gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
      gl.readBuffer(buffer);
      const bytes = new Uint8Array(width * height * 4);
      gl.readPixels(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, bytes);
      return gl.getError() === gl.NO_ERROR ? flipRows(bytes, width, height) : null;
    };
    const composite = read(null, gl.BACK);
    const target = renderer.sceneTarget;
    const scene = target?.framebuffer ? read(target.framebuffer, gl.COLOR_ATTACHMENT0) : null;
    const emission = target?.framebuffer && target.attachments >= 2 ? read(target.framebuffer, gl.COLOR_ATTACHMENT1) : null;
    if (target?.framebuffer) gl.readBuffer(gl.COLOR_ATTACHMENT0);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    return { composite, scene, emission, width, height, rowOrder: 'top-left', channelOrder: 'rgba', source: 'harness-readPixels' };
  };
  const normalizeCapture = (capture, source) => {
    if (!capture) return null;
    const out = { width: capture.width, height: capture.height, source: capture.source || source, rowOrder: capture.rowOrder, channelOrder: capture.channelOrder };
    for (const name of ['composite', 'scene', 'emission']) {
      const bytes = capture[name];
      out[name] = bytes && bytes.length === capture.width * capture.height * 4 ? new Uint8Array(bytes.buffer || bytes, bytes.byteOffset || 0, bytes.length) : null;
      if (bytes && !out[name]) out[`${name}Error`] = `length ${bytes.length} != ${capture.width}x${capture.height}x4`;
    }
    if (capture.attribution && capture.attribution.byteLength === capture.width * capture.height * 4) {
      out.attribution = new Uint8Array(capture.attribution.buffer || capture.attribution, capture.attribution.byteOffset || 0, capture.attribution.byteLength);
      out.attributionFormat = capture.attributionFormat || (capture.attribution instanceof Uint32Array ? 'r32uint' : 'rgba8');
    } else {
      out.attribution = null;
      out.attributionFormat = null;
    }
    if (out.rowOrder && out.rowOrder !== 'top-left') out.error = `rowOrder ${out.rowOrder}`;
    if (out.channelOrder && out.channelOrder !== 'rgba') out.error = `channelOrder ${out.channelOrder}`;
    return out;
  };

  // Render the frozen frame `passes` times and capture the last one inside
  // its own task (the WebGPU current texture expires with the task).
  T.renderCapture = async (renderer, backend, passes = 3, { includeAttribution = false, frame = T.frame } = {}) => {
    let ok = false;
    for (let i = 0; i < passes; i++) {
      renderer.prepareFrame?.(frame.feed);
      ok = renderer.render(frame) === true;
      if (i < passes - 1 && backend === 'webgpu') await renderer.drain?.();
    }
    let capture = null;
    let reason = null;
    if (typeof renderer.debugCaptureTargets === 'function') {
      capture = normalizeCapture(
        await renderer.debugCaptureTargets(includeAttribution ? { includeAttribution: true } : undefined),
        'debugCaptureTargets',
      );
      if (!capture) reason = 'debugCaptureTargets() returned nothing';
    } else if (backend === 'webgl') {
      capture = normalizeCapture(glReadback(renderer), 'harness-readPixels');
    } else {
      reason = 'renderer has no debugCaptureTargets()';
    }
    const { DAYTIME_WORK_BLOOM_STRENGTH, effectBudgetMode } = await import(`${GPU}GpuWorldPolicy.js`);
    const level = Math.min(renderer.qualityLadder.getLevel(), 2);
    const hasDaytimeEmitter = renderer.sourceEnergy?.bucket === 'daylight'
      && (frame.records || []).some(r => r?.daytimeEmitter && r.emissiveSource && (r.emissiveGate ?? 1) > 0.01);
    const bloomEnergy = hasDaytimeEmitter ? DAYTIME_WORK_BLOOM_STRENGTH : (renderer.sourceEnergy?.bloom ?? 1);
    const needsBloom = effectBudgetMode('bloom', level) !== 'off'
      && (renderer.lightCount > 0 || hasDaytimeEmitter) && bloomEnergy > 0 && !renderer._display?.hdr;
    const emissionRequired = needsBloom || Boolean(renderer._display || renderer._rolesWritten);
    const emissionWritten = renderer._targetNeedsEmission === true;
    const emissionAllocated = backend === 'webgl'
      ? Boolean(renderer.sceneTarget?.textures[1]) : Boolean(renderer.sceneTarget?.emission);
    if (backend === 'webgpu') await renderer.drain?.();
    return { ok, capture, reason, emissionRequired, emissionWritten, emissionAllocated };
  };

  T.makeWebgl = async () => {
    const { GpuWorldRenderer } = await import(`${GPU}GpuWorldRenderer.js`);
    const canvas = document.createElement('canvas');
    canvas.width = T.width;
    canvas.height = T.height;
    const renderer = new GpuWorldRenderer(canvas, { enabled: true });
    renderer.fxView = T.fxView;
    renderer.resize(T.width, T.height);
    renderer.qualityLadder.setOverride(0);
    return renderer;
  };

  // Resolves { renderer } or { reason } (never throws): the skeleton may be
  // absent, unavailable or inactive.
  T.makeWebgpu = async () => {
    let module;
    try {
      module = await import(`${GPU}GpuWorldRendererWebGPU.js`);
    } catch (error) {
      return { reason: `GpuWorldRendererWebGPU.js not loadable: ${String(error?.message || error).slice(0, 160)}` };
    }
    if (typeof module.createGpuWorldRendererWebGPU !== 'function') return { reason: 'createGpuWorldRendererWebGPU not exported' };
    // The app's own path (IsometricRenderer.resolveBackend): a prepared
    // device + pipelines when the module offers it, else the bare probe.
    let probe = null;
    const prepare = module.prepareGpuWorldWebGPU || module.probeWebGpu;
    if (typeof prepare === 'function') {
      try { probe = await prepare(); } catch (error) { return { reason: `${prepare.name} threw: ${error?.message || error}` }; }
      if (!probe?.available) return { reason: `${prepare.name} unavailable: ${probe?.reason || 'no reason'}` };
    }
    const canvas = document.createElement('canvas');
    canvas.width = T.width;
    canvas.height = T.height;
    let renderer;
    try {
      renderer = module.createGpuWorldRendererWebGPU({ canvas, enabled: true, device: probe?.device, adapter: probe?.adapter, pipelines: probe?.pipelines });
      renderer = await renderer;
      if (renderer?.ready) await renderer.ready;
    } catch (error) {
      return { reason: `createGpuWorldRendererWebGPU threw: ${String(error?.message || error).slice(0, 160)}` };
    }
    if (!renderer) return { reason: 'createGpuWorldRendererWebGPU returned null' };
    renderer.fxView = T.fxView;
    renderer.resize?.(T.width, T.height);
    renderer.qualityLadder?.setOverride?.(0);
    if (renderer.isActive?.() === false) return { renderer, reason: 'renderer not active' };
    const info = probe?.adapter?.info;
    return { renderer, adapter: info ? { vendor: info.vendor, architecture: info.architecture, fallback: probe.isFallbackAdapter ?? info.isFallbackAdapter ?? null } : null };
  };

  // The availability half of makeWebgpu: the app's own WebGPU probe (the same
  // first stage the case path's n/a detection runs), without building a
  // renderer or compiling pipelines. Hosts without a hardware adapter answer
  // { available: false, reason } here, so callers report n/a instead of
  // waiting out a freeze that can never succeed (the app takes such a page to
  // the Canvas world, which records no GPU frame context).
  T.webgpuProbe = async () => {
    let module;
    try {
      module = await import(`${GPU}GpuWorldRendererWebGPU.js`);
    } catch (error) {
      return { available: false, reason: `GpuWorldRendererWebGPU.js not loadable: ${String(error?.message || error).slice(0, 160)}` };
    }
    const probe = module.probeWebGpu || module.prepareGpuWorldWebGPU;
    if (typeof probe !== 'function') return { available: true, reason: null };
    try {
      const result = await probe();
      if (!result?.available) return { available: false, reason: `${probe.name} unavailable: ${result?.reason || 'no reason'}` };
    } catch (error) {
      return { available: false, reason: `${probe.name} threw: ${error?.message || error}` };
    }
    return { available: true, reason: null };
  };

  // rimTier: backing pixels a frame record samples from a source texel with
  // 0 < a < 255 (nearest mapping of the record's rect onto its source rect,
  // reflect mirrored, screen-space rects passed through), dilated by 1 px.
  T.rimMask = async () => {
    const policy = await import(`${GPU}GpuWorldPolicy.js`);
    const { resolveFxCamera } = await import(`${GPU}GpuFrameState.js`);
    const F = policy.GPU_RECORD_FLAGS;
    const width = T.width;
    const height = T.height;
    const view = resolveFxCamera(T.frame.camera, T.fxView);
    const raw = new Uint8Array(width * height);
    const sources = new Map();
    const alphaOf = (source, sw, sh) => {
      if (sources.has(source)) return sources.get(source);
      let entry = null;
      try {
        const canvas = new OffscreenCanvas(sw, sh);
        const g = canvas.getContext('2d', { willReadFrequently: true });
        g.drawImage(source, 0, 0);
        const data = g.getImageData(0, 0, sw, sh).data;
        const alpha = new Uint8Array(sw * sh);
        let translucent = false;
        for (let i = 0; i < alpha.length; i++) {
          const a = data[i * 4 + 3];
          alpha[i] = a;
          if (a > 0 && a < 255) translucent = true;
        }
        entry = translucent ? { alpha, width: sw, height: sh } : null;
      } catch {
        entry = null;
      }
      sources.set(source, entry);
      return entry;
    };
    const records = [...T.frame.records, ...(T.frame.marks || [])];
    let sampledRecords = 0;
    for (let i = 0; i < records.length; i++) {
      const n = policy.normalizeGpuRecord(records[i], i);
      if (!policy.validGpuRecord(n)) continue;
      const flags = n.flags | 0;
      if (flags & F.cueRun) continue;
      const src = alphaOf(n.source, n.sourceWidth, n.sourceHeight);
      if (!src) continue;
      sampledRecords++;
      const mirrored = (flags & F.reflect) !== 0;
      const wy0 = mirrored ? n.y + n.height : n.y;
      let x0; let x1; let y0; let y1;
      if (flags & F.screenSpace) {
        x0 = n.x; x1 = n.x + n.width; y0 = wy0; y1 = wy0 + n.height;
      } else {
        x0 = (n.x + view.xy[0]) * view.scale;
        x1 = (n.x + n.width + view.xy[0]) * view.scale;
        y0 = (wy0 + view.xy[1]) * view.scale;
        y1 = (wy0 + n.height + view.xy[1]) * view.scale;
      }
      const px0 = Math.max(0, Math.ceil(x0 - 0.5));
      const px1 = Math.min(width, Math.ceil(x1 - 0.5));
      const py0 = Math.max(0, Math.ceil(y0 - 0.5));
      const py1 = Math.min(height, Math.ceil(y1 - 0.5));
      if (px1 <= px0 || py1 <= py0) continue;
      const spanX = x1 - x0;
      const spanY = y1 - y0;
      for (let py = py0; py < py1; py++) {
        let v = (py + 0.5 - y0) / spanY;
        if (mirrored) v = 1 - v;
        const ty = Math.min(src.height - 1, Math.max(0, Math.floor(n.sy + v * n.sh)));
        const rowBase = ty * src.width;
        const outBase = py * width;
        for (let px = px0; px < px1; px++) {
          const tx = Math.min(src.width - 1, Math.max(0, Math.floor(n.sx + ((px + 0.5 - x0) / spanX) * n.sw)));
          const a = src.alpha[rowBase + tx];
          if (a > 0 && a < 255) raw[outBase + px] = 1;
        }
      }
    }
    const mask = new Uint8Array(width * height);
    let pixels = 0;
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        let hit = 0;
        for (let dy = -1; dy <= 1 && !hit; dy++) {
          const yy = y + dy;
          if (yy < 0 || yy >= height) continue;
          for (let dx = -1; dx <= 1; dx++) {
            const xx = x + dx;
            if (xx >= 0 && xx < width && raw[yy * width + xx]) { hit = 1; break; }
          }
        }
        if (hit) { mask[y * width + x] = 1; pixels++; }
      }
    }
    T.rim = mask;
    return { pixels, share: pixels / (width * height), sampledRecords, translucentSources: [...sources.values()].filter(Boolean).length };
  };

  // §5.2 metric for one target, plus a diff image: d=0 dimmed reference luma,
  // d=1 blue, d 2-3 yellow, d>=4 red, rimTier pixels over 1 LSB magenta.
  // `image`: 'always', 'diff' (only when something differs) or false.
  T.compare = async (a, b, image) => {
    const width = T.width;
    const height = T.height;
    const count = width * height;
    const rim = T.rim;
    const histogram = new Array(256).fill(0);
    const pixelD = new Uint8Array(count);
    let channelLe1 = 0;
    for (let p = 0, i = 0; p < count; p++, i += 4) {
      let d = 0;
      for (let c = 0; c < 4; c++) {
        const dc = Math.abs(a[i + c] - b[i + c]);
        if (dc <= 1) channelLe1++;
        if (dc > d) d = dc;
      }
      pixelD[p] = d;
      histogram[d]++;
    }
    let over = 0;
    let rimOver = 0;
    let rimPixels = 0;
    for (let p = 0; p < count; p++) {
      if (rim?.[p]) rimPixels++;
      if (pixelD[p] > 1) { over++; if (rim?.[p]) rimOver++; }
    }
    let maxAbsDiff = 0;
    for (let d = 255; d > 0; d--) if (histogram[d]) { maxAbsDiff = d; break; }
    // Worst 100: every pixel above the cut (fewer than 100), then pixels at
    // the cut in scan order until 100.
    let cut = maxAbsDiff;
    let above = 0;
    while (cut > 1 && above + histogram[cut] < 100) { above += histogram[cut]; cut--; }
    const worst = [];
    if (maxAbsDiff > 0) {
      let atCut = 0;
      for (let p = 0; p < count; p++) {
        const d = pixelD[p];
        if (d < cut || d === 0) continue;
        if (d === cut) { if (atCut >= 100 - above) continue; atCut++; }
        const i = p * 4;
        worst.push({ x: p % width, y: Math.floor(p / width), d, webgl: [a[i], a[i + 1], a[i + 2], a[i + 3]], webgpu: [b[i], b[i + 1], b[i + 2], b[i + 3]], rim: Boolean(rim?.[p]) });
      }
      worst.sort((l, r) => r.d - l.d || l.y - r.y || l.x - r.x);
    }
    const hist = {};
    histogram.forEach((n, d) => { if (n) hist[d] = n; });
    const shareLe1 = (histogram[0] + histogram[1]) / count;
    const result = {
      pixels: count,
      shareLe1,
      shareEq0: histogram[0] / count,
      channelShareLe1: channelLe1 / (count * 4),
      maxAbsDiff,
      histogram: hist,
      over1: over,
      rimTier: { pixels: rimPixels, share: rimPixels / count, over1: rimOver, nonRimOver1: over - rimOver },
      worst,
      pass: shareLe1 >= 0.999,
    };
    result.verdict = result.pass ? 'pass' : (over > 0 && rimOver === over ? 'P1-limited' : 'fail');
    if (image === 'always' || (image === 'diff' && maxAbsDiff > 0)) {
      const diff = new Uint8Array(count * 4);
      for (let p = 0, i = 0; p < count; p++, i += 4) {
        const d = pixelD[p];
        let r; let g; let bl;
        if (d === 0) { const l = (a[i] * 0.2126 + a[i + 1] * 0.7152 + a[i + 2] * 0.0722) * 0.3; r = g = bl = l; }
        else if (d > 1 && rim?.[p]) { r = 255; g = 0; bl = 255; }
        else if (d === 1) { r = 0; g = 90; bl = 255; }
        else if (d <= 3) { r = 255; g = 200; bl = 0; }
        else { r = 255; g = 0; bl = 0; }
        diff[i] = r; diff[i + 1] = g; diff[i + 2] = bl; diff[i + 3] = 255;
      }
      result.image = await T.png(diff, width, height);
    }
    return result;
  };

  // Nearest-neighbour expansion with the same leading crop as #worldStack.
  const replayMetric = (native, scaled, overlay) => {
    const { nativeWidth: width, nativeHeight: height, divisor, padX, padY } = T.fxView;
    if (native?.length !== width * height * 4 || scaled?.length !== T.width * T.height * 4) {
      throw new Error('native replay has missing or mismatched readback dimensions');
    }
    let equal = 0;
    let withinOne = 0;
    let maxAbsDiff = 0;
    for (let y = 0; y < height; y++) {
      const row = Math.floor((y + padY) / divisor) * T.width;
      for (let x = 0; x < width; x++) {
        const i = (y * width + x) * 4;
        const j = (row + Math.floor((x + padX) / divisor)) * 4;
        // Both readbacks are premultiplied. The same foreground cancels
        // under source-over, leaving the uncovered fraction of the delta.
        const uncovered = overlay ? 1 - overlay[i + 3] / 255 : 1;
        let d = 0;
        for (let c = 0; c < 4; c++) d = Math.max(d, Math.round(Math.abs(native[i + c] - scaled[j + c]) * uncovered));
        if (!d) equal++;
        if (d <= 1) withinOne++;
        maxAbsDiff = Math.max(maxAbsDiff, d);
      }
    }
    return { shareEq0: equal / (width * height), shareLe1: withinOne / (width * height), maxAbsDiff };
  };

  T.nativeReplay = async (renderer, backend, scaled) => {
    const { nativeWidth: width, nativeHeight: height } = T.fxView;
    // A static, unlit world-space checker isolates projection and cropping
    // from bloom and other shading that depends on the sampling grid.
    const { resolveCamera } = await import(`${GPU}GpuFrameState.js`);
    const { xy, scale } = resolveCamera(T.frame.camera);
    const source = new OffscreenCanvas(32, 32);
    const ctx = source.getContext('2d');
    ctx.fillStyle = '#f0bf42';
    ctx.fillRect(0, 0, 32, 32);
    ctx.fillStyle = '#316486';
    for (let y = 0; y < 32; y++) for (let x = y % 2; x < 32; x += 2) ctx.fillRect(x, y, 1, 1);
    const frame = {
      forceFreshOutput: true, camera: T.frame.camera, feed: { timeMs: 0, motionScale: 0, reducedMotion: true },
      records: [{ id: 'static-unlit', source, material: 'unlit', width: 32, height: 32,
        x: Math.round(width / (2 * scale) - xy[0]) - 16, y: Math.round(height / (2 * scale) - xy[1]) - 16 }],
    };
    const probe = async () => {
      const { ok, capture } = await T.renderCapture(renderer, backend, 1, { frame });
      const scene = capture?.scene;
      if (!ok || !scene?.some((v, i) => i % 4 === 0 && v !== scene[0])) {
        throw new Error(backend + ' unlit replay missing or blank');
      }
      return scene;
    };
    const small = await probe();
    renderer.fxView = null;
    renderer.resize(width, height);
    const staticUnlit = replayMetric(await probe(), small, null);
    const replay = await T.renderCapture(renderer, backend);
    if (!replay.ok) throw new Error(backend + ' native replay unavailable');
    return { ...replayMetric(replay.capture?.composite, scaled, T.overlay), staticUnlit };
  };

  // The whole case: WebGL2 A, WebGPU, WebGL2 B; compare A vs WebGPU per
  // target and A vs B as the reference's own stability control.
  T.runCase = async ({ images }) => {
    const out = { backing: [T.width, T.height], targets: {}, webgpu: {}, webgl: {} };
    out.rim = await T.rimMask();
    const gl = await T.makeWebgl();
    const a = await T.renderCapture(gl, 'webgl', 3, { includeAttribution: true });
    out.webgl = { ok: a.ok, source: a.capture?.source || null, fat: gl.fatPixelsFrame ?? null, lightAdmission: gl.lightAdmission || null, markRecords: gl.markRecords ?? null };
    if (!a.ok) out.error = 'the WebGL2 reference render() returned false';
    const made = await T.makeWebgpu();
    let g = null;
    if (made.renderer && !made.reason) {
      try {
        g = await T.renderCapture(made.renderer, 'webgpu', 3, { includeAttribution: true });
      } catch (error) {
        g = { ok: false, capture: null, reason: `render/capture threw: ${String(error?.message || error).slice(0, 200)}` };
      }
      const diag = made.renderer.getDiagnostics?.() || null;
      out.webgpu = {
        ok: g.ok, source: g.capture?.source || null, adapter: made.adapter || null, reason: g.reason || (g.ok ? null : 'render() returned false'),
        fat: made.renderer.fatPixelsFrame ?? null, lightAdmission: diag?.lightAdmission ?? made.renderer.lightAdmission ?? null,
        markRecords: made.renderer.markRecords ?? null,
      };
    } else {
      out.webgpu = { ok: false, reason: made.reason, adapter: made.adapter || null };
    }
    const b = await T.renderCapture(gl, 'webgl');
    if (!b.ok && !out.error) out.error = 'the second WebGL2 reference render() returned false';
    const stable = a.ok && b.ok && a.capture?.composite && b.capture?.composite
      ? a.capture.composite.every((v, i) => v === b.capture.composite[i])
      : false;
    out.webglSelfStable = stable;
    // Replay fidelity: the app's own resident world on the same frozen
    // context. A fresh renderer that misses app-held state (a released
    // source, a resident-only texture) shows up here, not as parity.
    const appWorld = window.__claudeVilleApp.renderer.gpuWorld;
    if (appWorld?.gl && appWorld.width === T.width && appWorld.height === T.height && a.capture?.composite) {
      const app = await T.renderCapture(appWorld, 'webgl', 1);
      const ref = a.capture.composite;
      const got = app.capture?.composite;
      let diffPixels = 0;
      let maxAbsDiff = 0;
      if (got) {
        for (let i = 0; i < ref.length; i += 4) {
          let d = 0;
          for (let c = 0; c < 4; c++) d = Math.max(d, Math.abs(ref[i + c] - got[i + c]));
          if (d) { diffPixels++; maxAbsDiff = Math.max(maxAbsDiff, d); }
        }
      }
      out.appReplay = got ? { diffPixels, share: diffPixels / (T.width * T.height), maxAbsDiff } : { status: 'n/a' };
    }
    out.sameLightAdmission = out.webgpu.lightAdmission && out.webgl.lightAdmission
      ? JSON.stringify(out.webgpu.lightAdmission) === JSON.stringify(out.webgl.lightAdmission) : null;
    out.sameMarkRecords = out.webgpu.ok ? out.webgpu.markRecords === out.webgl.markRecords : null;
    out.sameFatGate = out.webgpu.ok ? out.webgpu.fat === out.webgl.fat : null;
    for (const name of ['composite', 'scene', 'emission']) {
      const ref = a.capture?.[name];
      const test = g?.capture?.[name];
      if (name === 'emission' && a.ok && g?.ok) {
        if (a.emissionRequired || g.emissionRequired) {
          if (!a.emissionRequired || !g.emissionRequired || !a.emissionWritten || !g.emissionWritten
            || !a.emissionAllocated || !g.emissionAllocated || !ref || !test) {
            out.targets.emission = { status: 'fail', reason: 'required emission was not allocated, written and captured by both backends' };
            continue;
          }
        } else {
          // Unread emission has no output contract. A retained target can hold
          // an older frame; normalize both absent/retained cases to zero.
          if (a.emissionWritten || g.emissionWritten) {
            out.targets.emission = { status: 'fail', reason: 'unused emission was unexpectedly written' };
            continue;
          }
          out.targets.emission = { status: 'pass', contract: 'unused-zero', pixels: T.width * T.height, shareLe1: 1, shareEq0: 1, maxAbsDiff: 0 };
          continue;
        }
      }
      if (!ref) { out.targets[name] = { status: 'n/a', reason: `webgl ${name} not captured` }; continue; }
      if (!test) {
        out.targets[name] = { status: 'n/a', reason: out.webgpu.reason || g?.capture?.[`${name}Error`] || `webgpu ${name} not captured` };
        continue;
      }
      if (!out.webgpu.ok) { out.targets[name] = { status: 'n/a', reason: out.webgpu.reason }; continue; }
      const metric = await T.compare(ref, test, images ? (name === 'composite' ? 'always' : 'diff') : false);
      out.targets[name] = { status: name === 'emission' && metric.maxAbsDiff > EMISSION_MAX_LSB ? 'fail' : metric.verdict, ...metric };
    }
    const attrCapture = g?.capture?.attribution ? g.capture : a.capture?.attribution ? a.capture : null;
    if (attrCapture && a.capture?.composite && g?.capture?.composite) {
      const ref = a.capture.composite;
      const test = g.capture.composite;
      const count = T.width * T.height;
      const pixelD = new Uint8Array(count);
      for (let p = 0, i = 0; p < count; p++, i += 4) {
        pixelD[p] = Math.max(
          Math.abs(ref[i] - test[i]),
          Math.abs(ref[i + 1] - test[i + 1]),
          Math.abs(ref[i + 2] - test[i + 2]),
          Math.abs(ref[i + 3] - test[i + 3]),
        );
      }
      const bytesToBase64 = (arr) => {
        let str = '';
        for (let i = 0; i < arr.length; i += 0x8000) str += String.fromCharCode.apply(null, arr.subarray(i, i + 0x8000));
        return btoa(str);
      };
      out.attributionPayload = {
        format: attrCapture.attributionFormat,
        attributionBase64: bytesToBase64(attrCapture.attribution),
        pixelDBase64: bytesToBase64(pixelD),
        rimBase64: T.rim ? bytesToBase64(T.rim) : null,
        records: (T.frame?.records || []).map((rec, idx) => ({ id: rec.id || rec.debugId || rec.key || `record:${idx}` })),
      };
    }
    if (images) {
      if (a.capture?.composite) out.webglImage = await T.png(a.capture.composite, T.width, T.height);
      if (g?.capture?.composite) out.webgpuImage = await T.png(g.capture.composite, T.width, T.height);
    }
    if (T.fxView) {
      out.nativeReplay = {};
      if (a.capture?.composite) out.nativeReplay.webgl = await T.nativeReplay(gl, 'webgl', a.capture.composite);
      if (g?.capture?.composite) out.nativeReplay.webgpu = await T.nativeReplay(made.renderer, 'webgpu', g.capture.composite);
    }
    gl.dispose?.();
    made.renderer?.dispose?.();
    window.__claudeVilleApp.renderer._startLoop?.();
    return out;
  };

  // EN-10 — the app's frame-failure count (`_frameFailureStats.total`).
  const frameFailures = r => r._frameFailureStats?.total ?? 0;
  // EN-10 — a world that came back from a loss draws a real frame: the
  // frozen frame rendered on it equals a fresh WebGL2 renderer's render of
  // the same frame, bit for bit (the reference is self-stable, VQ-6).
  T.drawsFrozenFrame = async (world) => {
    // A restored or replacement world starts native. Allow its own dwell to
    // finish before comparing the live backing with the scaled reference.
    if (T.fxView) {
      const r = window.__claudeVilleApp.renderer;
      const deadline = performance.now() + 3000;
      while (!world.fxView && performance.now() < deadline) {
        await new Promise(resolve => requestAnimationFrame(resolve));
        r.renderNow();
      }
      if (r.gpuWorld !== world || world.width !== T.width || world.height !== T.height
          || world.fxView?.divisor !== T.fxView.divisor || world.fxView.padX !== T.fxView.padX
          || world.fxView.padY !== T.fxView.padY) return { ok: false, reason: 'scaled view did not recover' };
    }
    const got = await T.renderCapture(world, 'webgl', 1);
    const fresh = await T.makeWebgl();
    const ref = await T.renderCapture(fresh, 'webgl');
    fresh.dispose?.();
    const a = got.capture?.composite;
    const b = ref.capture?.composite;
    if (!got.ok || !a || !b || a.length !== b.length) return { ok: false, reason: got.ok ? 'no composite captured' : 'render() returned false' };
    let diffPixels = 0;
    for (let i = 0; i < a.length; i += 4) {
      if (a[i] !== b[i] || a[i + 1] !== b[i + 1] || a[i + 2] !== b[i + 2] || a[i + 3] !== b[i + 3]) diffPixels++;
    }
    return { ok: diffPixels === 0, diffPixels };
  };

  // EN-10 — WebGL2 context loss and restore on the app's own resident world
  // (booted with ?renderer=webgl): `WEBGL_lose_context.loseContext()` takes
  // the world inactive within a few frames, the loop rides the loss without
  // counting a frame failure, `restoreContext()` brings the same world back
  // active, and it then draws the frozen frame exactly as a fresh renderer.
  T.webglLoss = async () => {
    const r = window.__claudeVilleApp.renderer;
    const world = r.gpuWorld;
    const nextFrame = () => new Promise(resolve => requestAnimationFrame(() => resolve()));
    const result = { mode: r.worldRendererMode };
    if (r.worldRendererMode !== 'webgl' || !world?.gl) return { ...result, status: 'n/a', reason: 'no resident WebGL2 world' };
    const ext = world.gl.getExtension('WEBGL_lose_context');
    if (!ext) return { ...result, status: 'n/a', reason: 'WEBGL_lose_context unavailable' };
    const LOSS_MAX_FRAMES = 3;
    const RESTORE_MAX_FRAMES = 60;
    r._startLoop?.();
    const failures0 = frameFailures(r);
    ext.loseContext();
    result.framesToInactive = null;
    for (let frame = 1; frame <= 10; frame++) {
      await nextFrame();
      if (world.isActive() === false) { result.framesToInactive = frame; break; }
    }
    // Half a second lost: the loop keeps running and counts no failure.
    for (let frame = 0; frame < 30; frame++) await nextFrame();
    result.lostFrameFailures = frameFailures(r) - failures0;
    ext.restoreContext();
    result.framesToRestore = null;
    for (let frame = 1; frame <= RESTORE_MAX_FRAMES; frame++) {
      await nextFrame();
      if (world.isActive() === true && r.gpuWorld === world) { result.framesToRestore = frame; break; }
    }
    for (let frame = 0; frame < 10; frame++) await nextFrame();
    result.frameFailures = frameFailures(r) - failures0;
    result.failuresPaused = r._frameFailureStats?.paused === true;
    result.after = { mode: r.worldRendererMode, sameWorld: r.gpuWorld === world, active: world.isActive() === true };
    r._stopLoop();
    result.drawn = result.after.active ? await T.drawsFrozenFrame(world) : { ok: false, reason: 'world not active after restore' };
    const checks = [
      result.framesToInactive !== null && result.framesToInactive <= LOSS_MAX_FRAMES,
      result.framesToRestore !== null,
      result.frameFailures === 0,
      !result.failuresPaused,
      result.after.mode === 'webgl' && result.after.sameWorld,
      result.drawn.ok === true,
    ];
    result.status = checks.every(Boolean) ? 'pass' : 'fail';
    r._startLoop?.();
    return result;
  };

  // §5.4 device loss. With the app's own WebGPU world (booted with
  // ?renderer=webgpu): an explicit destroy() is unrecoverable, so the app
  // must see the world inactive within a frame, hold its last presented
  // frame meanwhile and hand over to a fresh WebGL2 world (fallbackOk). The
  // rebuild — `_rebuildDevice()` restores a frame equal to the one before —
  // runs on a harness-built WebGPU renderer, which no app replaces.
  T.deviceLoss = async () => {
    const app = window.__claudeVilleApp;
    const r = app.renderer;
    const nextFrame = () => new Promise(resolve => requestAnimationFrame(() => resolve()));
    // Detection bound after destroy(). The WebGL2 world then builds, re-bakes
    // the terrain and draws its swap frame in three idle tasks while the loop
    // holds the last frame (IsometricRenderer._stepFallbackPrep): each lets
    // one held frame through, so it takes over by the fourth frame after.
    const DEVICE_LOSS_MAX_FRAMES = 3;
    const FALLBACK_IDLE_STEPS = 3;
    const appWorld = r.gpuWorld?.backend === 'webgpu' && r.gpuWorld.device ? r.gpuWorld : null;
    const result = { appWorld: Boolean(appWorld), mode: r.worldRendererMode, fallbackOk: null };
    const awaitInactive = async (world) => {
      for (let frame = 1; frame <= 10; frame++) {
        await nextFrame();
        if (world.isActive() === false) return frame;
      }
      return null;
    };
    if (appWorld) {
      r._startLoop?.();
      const failures0 = frameFailures(r);
      const lost = appWorld.device.lost;
      appWorld.device.destroy();
      result.framesToInactive = await awaitInactive(appWorld);
      const info = await Promise.race([lost, new Promise(resolve => setTimeout(() => resolve(null), 3000))]);
      result.lostInfo = info ? { reason: info.reason, message: String(info.message || '').slice(0, 200) } : null;
      const diag = appWorld.getDiagnostics?.() || {};
      result.deviceLost = diag.deviceLost ?? null;
      result.failure = diag.failure ?? null;
      let framesToWebgl = null;
      for (let frame = 1; frame <= 30; frame++) {
        await nextFrame();
        if (r.worldRendererMode === 'webgl' && r.gpuWorld?.isActive?.() === true) { framesToWebgl = frame; break; }
      }
      const fx = document.getElementById('worldFxCanvas');
      const style = fx ? getComputedStyle(fx) : null;
      result.fallback = {
        mode: r.worldRendererMode,
        gpuActive: r.gpuWorld?.isActive?.() === true,
        framesToWebgl,
        fxCanvasVisible: style ? style.display !== 'none' && style.visibility !== 'hidden' && Number(style.opacity) > 0 : null,
        reason: r.worldBackendReason,
      };
      // EN-10 — the handover itself fails no frame, and the WebGL2 world it
      // hands to draws: after a few loop frames, the frozen frame rendered on
      // it equals a fresh WebGL2 renderer's.
      for (let frame = 0; frame < 10; frame++) await nextFrame();
      result.fallback.frameFailures = frameFailures(r) - failures0;
      result.fallback.failuresPaused = r._frameFailureStats?.paused === true;
      r._stopLoop();
      result.fallback.drawn = r.gpuWorld?.isActive?.() === true ? await T.drawsFrozenFrame(r.gpuWorld) : { ok: false, reason: 'no active world' };
      result.fallbackOk = result.fallback.mode === 'webgl' && result.fallback.gpuActive
        && framesToWebgl !== null && framesToWebgl <= DEVICE_LOSS_MAX_FRAMES + 1 + FALLBACK_IDLE_STEPS
        && result.fallback.fxCanvasVisible === true && /webgpu failed in frame: device/.test(result.fallback.reason || '')
        && result.fallback.frameFailures === 0 && !result.fallback.failuresPaused && result.fallback.drawn.ok === true;
    }
    const made = await T.makeWebgpu();
    if (!made.renderer || made.reason) {
      made.renderer?.dispose?.();
      if (appWorld) r._startLoop?.();
      return { ...result, status: 'n/a', reason: made.reason || 'no WebGPU renderer' };
    }
    const world = made.renderer;
    if (typeof world._rebuildDevice !== 'function' || !world.device) {
      world.dispose?.();
      if (appWorld) r._startLoop?.();
      return { ...result, status: 'n/a', reason: 'renderer has no device/_rebuildDevice()' };
    }
    world.qualityLadder?.setOverride?.(0);
    const before = await T.renderCapture(world, 'webgpu');
    if (!before.capture?.composite) {
      world.dispose?.();
      if (appWorld) r._startLoop?.();
      return { ...result, status: 'n/a', reason: before.reason || 'no composite before loss' };
    }
    const lost = world.device.lost;
    world.device.destroy();
    const standaloneFrames = await awaitInactive(world);
    if (!appWorld) result.framesToInactive = standaloneFrames;
    // `device.lost` resolves asynchronously after destroy(); no synchronous
    // signal exists (getCurrentTexture/submit/createBuffer all succeed on a
    // destroyed device), so detection lands 1-3 rAFs later on a loaded host.
    // The canvas holds the last good frame meanwhile (audit8/ReAuditP4:
    // 0 dark frames over ~440 screencast frames), so the gate is time-bounded.
    result.inactiveInTime = result.framesToInactive !== null && result.framesToInactive <= DEVICE_LOSS_MAX_FRAMES;
    const info = await Promise.race([lost, new Promise(resolve => setTimeout(() => resolve(null), 3000))]);
    if (!appWorld) result.lostInfo = info ? { reason: info.reason, message: String(info.message || '').slice(0, 200) } : null;
    const diag = world.getDiagnostics?.() || {};
    if (!appWorld) result.deviceLost = diag.deviceLost ?? null;
    result.deviceLostReason = Boolean(result.deviceLost && (result.deviceLost.reason || typeof result.deviceLost === 'string'));
    let rebuilt = false;
    try { rebuilt = (await world._rebuildDevice()) !== false; } catch (error) { result.rebuildError = String(error?.message || error).slice(0, 200); }
    result.rebuilt = rebuilt && world.isActive() === true;
    if (result.rebuilt) {
      world.qualityLadder?.setOverride?.(0);
      const after = await T.renderCapture(world, 'webgpu');
      if (after.capture?.composite) {
        T.rim = null;
        const metric = await T.compare(before.capture.composite, after.capture.composite, false);
        delete metric.worst;
        result.afterRebuild = metric;
      } else {
        result.afterRebuild = { status: 'n/a', reason: after.reason };
      }
    }
    const checks = [result.inactiveInTime, result.deviceLostReason, result.rebuilt, result.afterRebuild?.pass === true];
    if (result.fallbackOk !== null) checks.push(result.fallbackOk);
    result.status = checks.every(Boolean) ? 'pass' : 'fail';
    world.dispose?.();
    if (appWorld) r._startLoop?.();
    return result;
  };
}

// ---------------------------------------------------------------------------
async function openCase(browser, baseUrl, { size, scenario, reducedMotion, renderer, date, scaled = false }) {
  const context = await browser.newContext({
    viewport: { width: size.width, height: size.height },
    deviceScaleFactor: size.dpr,
    reducedMotion: reducedMotion ? 'reduce' : 'no-preference',
  });
  await context.addInitScript(() => {
    try { localStorage.setItem('cv-auto-camera', '0'); } catch {}
  });
  const page = await context.newPage();
  if (date) await page.clock.setFixedTime(new Date(`${date}T12:00:00`));
  const errors = [];
  page.on('pageerror', error => errors.push(String(error?.message || error).slice(0, 300)));
  page.on('console', (message) => {
    const text = message.text();
    // A backend's own render-failure warning names the cause of an n/a.
    if (message.type() === 'warning' && /\[GpuWorldRenderer/.test(text)) { errors.push(text.slice(0, 300)); return; }
    if (message.type() !== 'error') return;
    // A missing module is reported as n/a with its reason instead.
    if (/Failed to load resource/.test(text)) return;
    errors.push(text.slice(0, 300));
  });
  const url = new URL(`${baseUrl}/`);
  url.searchParams.set('sim', '1');
  url.searchParams.set('scenario', scenario);
  url.searchParams.set('renderer', renderer);
  if (!scaled) url.searchParams.set('fxScale', 'native');
  await page.goto(url.href, { waitUntil: 'load', timeout: 60_000 });
  await page.waitForFunction(() => {
    const app = window.__claudeVilleApp;
    return app?._bootState === 'ready' && Boolean(app?.renderer?.camera);
  }, null, { timeout: 60_000 });
  await page.evaluate(`(${installParityHelpers.toString()})()`);
  return { context, page, errors };
}

async function poseAndFreeze(page, item, size, settleSeconds, scaled = false) {
  // The opening glide owns the camera for its first seconds. A scenario that
  // selects an agent opens its panel, which narrows the World: close it so the
  // backing is the gate size.
  await page.waitForTimeout(4500);
  await page.keyboard.press('Escape');
  const args = { scenario: item.scenario, hour: item.hour, weather: WEATHER[item.weather], zoom: item.zoom, flight: size.flight, looks: LOOK_OVERRIDES };
  await page.evaluate(a => window.__webgpuParity.pose(a), args);
  await page.waitForTimeout(settleSeconds * 1000);
  const pose = await page.evaluate(a => window.__webgpuParity.pose(a), args);
  const freezeArgs = { flight: size.flight, id: item.id, date: item.date, looks: LOOK_OVERRIDES };
  if (scaled) {
    // The second pose can match an old view. Force a fresh submission even
    // under reduced motion, then stop the loop in the very same callback.
    const handle = await page.waitForFunction(({ pose, freezeArgs }) => {
      const r = window.__claudeVilleApp.renderer;
      const matches = p => p?.x === pose.x && p.y === pose.y && p.zoom === pose.zoom;
      if (!matches(r.camera) || !r.renderNow()) return false;
      const world = r.gpuWorld;
      if (!matches(r.camera) || !matches(r._fxPose) || r._fxPose.world !== world
          || world?.fxView?.divisor !== pose.zoom || !(world.frames > pose.frames)
          || world.lastFrameHeld || world.lastFrameReused || !r._gpuRenderContext?.records?.length) return false;
      return window.__webgpuParity.freeze(freezeArgs);
    }, { pose, freezeArgs }, { timeout: 30_000 });
    try {
      return { pose, frozen: await handle.jsonValue() };
    } finally {
      await handle.dispose();
    }
  }
  await page.waitForFunction(() => Boolean(window.__claudeVilleApp?.renderer?._gpuRenderContext?.records?.length), null, { timeout: 30_000 });
  await page.waitForTimeout(500);
  const frozen = await page.evaluate(a => window.__webgpuParity.freeze(a), freezeArgs);
  return { pose, frozen };
}

function writePng(file, base64) {
  if (base64) writeFileSync(file, Buffer.from(base64, 'base64'));
}

function pct(value) {
  return Number.isFinite(value) ? `${(value * 100).toFixed(3)}%` : 'n/a';
}

function targetCell(target) {
  if (!target || target.status === 'n/a') return 'n/a';
  return `${pct(target.shareLe1)} max ${target.maxAbsDiff} ${target.status}`;
}

export function caseVerdict(row) {
  if (row.error || row.pageErrors?.length) return 'fail';
  if (Object.hasOwn(row, 'webglSelfStable') && row.webglSelfStable !== true) return 'fail';
  const emission = row.targets?.emission?.status;
  const composite = row.targets?.composite;
  if (emission === 'fail' || composite?.status === 'fail') return 'fail';
  if (row.fxView || row.nativeReplay) {
    for (const backend of ['webgl', 'webgpu']) {
      if (backend === 'webgpu' && composite?.status === 'n/a' && !row.webgpu?.ok) continue;
      const replay = row.nativeReplay?.[backend];
      if (replay?.staticUnlit?.shareEq0 !== 1 || !(replay.shareLe1 >= NATIVE_REPLAY_SHARE)) return 'fail';
    }
  }
  if (emission === 'P1-limited') return emission;
  if (!composite || composite.status === 'n/a') return 'n/a';
  return composite.status;
}

async function runDeviceLoss(browser, baseUrl, size, settleSeconds, scaled) {
  const item = PARITY_SCENARIOS[0];
  const { context, page, errors } = await openCase(browser, baseUrl, { size, scenario: item.scenario, reducedMotion: false, renderer: 'webgpu', scaled });
  try {
    // Without a hardware WebGPU adapter this page boots the Canvas world, so
    // the freeze wait below can never succeed. Detect it the way the case
    // path does (the app's own probe) and report n/a, not a 30 s timeout
    // recorded as fail.
    const probe = await page.evaluate(() => window.__webgpuParity.webgpuProbe());
    if (!probe.available) {
      return { scenario: item.id, size: size.label, status: 'n/a', reason: probe.reason, errors: errors.slice(0, 5) };
    }
    const { pose, frozen } = await poseAndFreeze(page, item, size, settleSeconds, scaled);
    const result = await page.evaluate(() => window.__webgpuParity.deviceLoss());
    return { scenario: item.id, size: size.label, pose, backing: frozen.backing, fxView: frozen.fxView, ...result, errors: errors.slice(0, 5) };
  } finally {
    await context.close();
  }
}

// EN-10 — WebGL2 context loss and restore on a ?renderer=webgl page.
async function runWebglLoss(browser, baseUrl, size, settleSeconds, scaled) {
  const item = PARITY_SCENARIOS[0];
  const { context, page, errors } = await openCase(browser, baseUrl, { size, scenario: item.scenario, reducedMotion: false, renderer: 'webgl', scaled });
  try {
    // Same guard as runDeviceLoss: on a host whose WebGL2 is software the app
    // boots the Canvas world, the freeze wait can never succeed, and the
    // in-page check's own n/a ('no resident WebGL2 world') applies.
    const resident = await page.evaluate(() => {
      const r = window.__claudeVilleApp?.renderer;
      return { mode: r?.worldRendererMode ?? null, reason: r?.worldBackendReason ?? null };
    });
    if (resident.mode !== 'webgl') {
      return { scenario: item.id, size: size.label, status: 'n/a', reason: resident.reason || `resident world is ${resident.mode || 'not booted'}`, errors: errors.slice(0, 5) };
    }
    const { pose, frozen } = await poseAndFreeze(page, item, size, settleSeconds, scaled);
    const result = await page.evaluate(() => window.__webgpuParity.webglLoss());
    return { scenario: item.id, size: size.label, pose, backing: frozen.backing, fxView: frozen.fxView, ...result, errors: errors.slice(0, 5) };
  } finally {
    await context.close();
  }
}

// gpu-burst FULL per backend. The tool needs `--renderer` to boot WebGPU; a
// tool without it records the WebGPU arm as n/a.
function runBurst(outDir) {
  const help = spawnSync(process.execPath, [GPU_BURST, '--help'], { encoding: 'utf8' }).stdout || '';
  const supportsRenderer = /--renderer/.test(help);
  const arms = {};
  for (const backend of ['webgl', 'webgpu']) {
    if (backend === 'webgpu' && !supportsRenderer) {
      arms[backend] = { status: 'n/a', reason: 'gpu-burst.mjs has no --renderer option' };
      continue;
    }
    const out = path.join(outDir, `burst-${backend}.json`);
    const args = [GPU_BURST, '--levels=0', '--viewport=1920x1080,5120x1440', '--zoom=1', '--contexts=3', `--out=${out}`];
    if (supportsRenderer) args.push(`--renderer=${backend}`);
    const loadStart = os.loadavg();
    console.log(`[webgpu-parity] gpu-burst ${backend} ...`);
    const run = spawnSync(process.execPath, args, { cwd: ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
    const loadEnd = os.loadavg();
    if (run.status !== 0 || !existsSync(out)) {
      arms[backend] = { status: 'error', exit: run.status, stderr: String(run.stderr || '').slice(-800), loadAverage: { start: loadStart, end: loadEnd } };
      continue;
    }
    const report = JSON.parse(readFileSync(out, 'utf8'));
    arms[backend] = {
      status: 'ran',
      loadAverage: { start: loadStart, end: loadEnd },
      cases: report.summary.cases.map(c => ({ viewport: c.viewport, zoom: c.zoom, level: c.level, wallMs: c.wallMs, wallSpreadMs: c.wallSpreadMs, cpuMs: c.cpuMs, contexts: c.contexts })),
      backings: [...new Set(report.runs.map(r => (r.backing || []).join('x')))],
      backends: [...new Set(report.runs.map(r => r.backend || null))],
    };
  }
  const comparison = [];
  if (arms.webgl?.status === 'ran' && arms.webgpu?.status === 'ran') {
    for (const c of arms.webgl.cases) {
      const other = arms.webgpu.cases.find(o => o.viewport === c.viewport && o.zoom === c.zoom && o.level === c.level);
      if (!other) continue;
      comparison.push({ viewport: c.viewport, webglMs: c.wallMs, webgpuMs: other.wallMs, webgpuNotSlower: other.wallMs <= c.wallMs });
    }
  }
  const loads = Object.values(arms).flatMap(a => (a.loadAverage ? [a.loadAverage.start[0], a.loadAverage.end[0]] : []));
  const quiet = loads.length > 0 && Math.max(...loads) < QUIET_LOAD;
  return { arms, comparison, quietHost: quiet, receipt: quiet ? 'quiet host (load < 4): a receipt' : 'not a receipt (host load >= 4 or unmeasured)' };
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const outDir = path.resolve(ROOT, options.out || path.join('output', 'webgpu-parity', stamp));
  mkdirSync(outDir, { recursive: true });
  let server = null;
  let browser = null;
  const report = {
    tool: 'webgpu-parity',
    contract: 'webgpu contract §5 (10.1 Stage A gate)',
    startedAt: new Date().toISOString(),
    browserVersion: null,
    host: { platform: os.platform(), arch: os.arch(), cpu: os.cpus()[0]?.model || null, loadAverageStart: os.loadavg() },
    passShare: PASS_SHARE,
    nativeReplayShare: options.scaled ? NATIVE_REPLAY_SHARE : undefined,
    options: { ...options, scenarios: options.scenarios.map(s => s.id), sizes: options.sizes.map(s => s.label) },
    cases: [],
    deviceLoss: null,
    webglLoss: null,
    burst: null,
  };
  try {
    server = await resolveServer(options.url);
    browser = await launchChromium({ headless: !options.headed, args: [...GPU_LAUNCH_ARGS] });
    report.browserVersion = browser.version();
    for (const size of options.sizes) {
      for (const item of options.scenarios) {
        const name = `${item.id}-${size.label.replace('@', 'dpr')}`;
        const row = { case: name, n: item.n, scenario: item.scenario, size: size.label, hour: item.hour, weather: item.weather, zoom: item.zoom };
        const { context, page, errors } = await openCase(browser, server.baseUrl, { size, scenario: item.scenario, reducedMotion: item.reducedMotion, renderer: 'webgl', date: item.date, scaled: options.scaled });
        try {
          const { pose, frozen } = await poseAndFreeze(page, item, size, options.settleSeconds, options.scaled);
          Object.assign(row, { pose, ...frozen });
          if (options.scaled && !frozen.fxView) throw new Error('the resident view did not enter integer FX scaling');
          if (pose.scenarioResolved !== item.scenario) throw new Error(`scenario ${item.scenario} resolved to ${pose.scenarioResolved}`);
          if (!pose.gpuWorldActive) throw new Error('the resident WebGL2 world is not active');
          const result = await page.evaluate(a => window.__webgpuParity.runCase(a), { images: options.images });
          const caseDir = path.join(outDir, name);
          if (options.images) {
            mkdirSync(caseDir, { recursive: true });
            writePng(path.join(caseDir, 'webgl.png'), result.webglImage);
            writePng(path.join(caseDir, 'webgpu.png'), result.webgpuImage);
            for (const target of TARGETS) {
              const t = result.targets[target];
              if (t?.image) { writePng(path.join(caseDir, `diff-${target}.png`), t.image); t.image = path.relative(outDir, path.join(caseDir, `diff-${target}.png`)); }
            }
          }
          delete result.webglImage;
          delete result.webgpuImage;
          if (result.targets?.composite) {
            const [bw, bh] = result.backing || [];
            applyStrictAttributionPolicy(result.targets.composite, result.attributionPayload || null, {
              width: bw || 0,
              height: bh || 0,
              strict: options.strictAttribution,
            });
          }
          delete result.attributionPayload;
          Object.assign(row, result);
        } catch (error) {
          row.error = String(error?.message || error).slice(0, 400);
        } finally {
          row.pageErrors = [...new Set(errors)].slice(0, 5);
          await context.close();
        }
        row.verdict = caseVerdict(row);
        report.cases.push(row);
        const c = row.targets?.composite;
        console.log(`[webgpu-parity] ${name}: ${row.verdict}${row.error ? ` (${row.error})` : ''}${c?.status === 'n/a' ? ` (${c.reason})` : ''}`);
      }
    }
    if (options.deviceLoss) {
      try {
        report.deviceLoss = await runDeviceLoss(browser, server.baseUrl, options.sizes[0], options.settleSeconds, options.scaled);
      } catch (error) {
        report.deviceLoss = { status: 'fail', error: String(error?.message || error).slice(0, 400) };
      }
      console.log(`[webgpu-parity] device loss: ${report.deviceLoss.status}${report.deviceLoss.reason ? ` (${report.deviceLoss.reason})` : ''}`);
      try {
        report.webglLoss = await runWebglLoss(browser, server.baseUrl, options.sizes[0], options.settleSeconds, options.scaled);
      } catch (error) {
        report.webglLoss = { status: 'fail', error: String(error?.message || error).slice(0, 400) };
      }
      console.log(`[webgpu-parity] webgl context loss: ${report.webglLoss.status}${report.webglLoss.reason ? ` (${report.webglLoss.reason})` : ''}`);
    }
  } finally {
    await browser?.close();
    await server?.stop();
  }
  if (options.burst) report.burst = runBurst(outDir);
  report.host.loadAverageEnd = os.loadavg();

  const verdicts = report.cases.map(row => row.verdict);
  if (report.deviceLoss) verdicts.push(report.deviceLoss.status);
  if (report.webglLoss) verdicts.push(report.webglLoss.status);
  const failed = verdicts.some(v => v === 'fail' || v === 'P1-limited');
  const incomplete = verdicts.some(v => v === 'n/a');
  report.verdict = failed ? 'FAIL' : incomplete ? 'INCOMPLETE' : 'PASS';
  writeFileSync(path.join(outDir, 'report.json'), JSON.stringify(report, null, 1));

  const table = report.cases.map(row => ({
    case: row.case,
    backing: row.backing ? row.backing.join('x') : '-',
    records: row.records ?? '-',
    marks: row.marks ?? '-',
    fat: row.webgl?.fat ?? '-',
    composite: targetCell(row.targets?.composite),
    scene: targetCell(row.targets?.scene),
    emission: targetCell(row.targets?.emission),
    rim: row.rim ? pct(row.rim.share) : '-',
    'rim>1': row.targets?.composite?.rimTier ? `${row.targets.composite.rimTier.over1}/${row.targets.composite.over1}` : '-',
    'attr(cls/unc)': row.targets?.composite?.attribution
      ? `${row.targets.composite.attribution.classifiedNonRimOver1}/${row.targets.composite.attribution.unclassifiedNonRimOver1}`
      : '-',
    glStable: row.webglSelfStable ?? '-',
    appReplay: row.appReplay?.diffPixels ?? '-',
    ...(options.scaled ? {
      'native GL/GPU': ['webgl', 'webgpu'].map(key => pct(row.nativeReplay?.[key]?.shareLe1)).join(' / '),
      'unlit max GL/GPU': ['webgl', 'webgpu'].map(key => row.nativeReplay?.[key]?.staticUnlit?.maxAbsDiff ?? '-').join(' / '),
    } : {}),
    verdict: row.verdict,
  }));
  console.table(table);
  if (report.deviceLoss) console.log('device loss:', JSON.stringify({ status: report.deviceLoss.status, reason: report.deviceLoss.reason, framesToInactive: report.deviceLoss.framesToInactive, inactiveInTime: report.deviceLoss.inactiveInTime, fallbackOk: report.deviceLoss.fallbackOk, rebuilt: report.deviceLoss.rebuilt, afterRebuild: report.deviceLoss.afterRebuild?.shareLe1, fallback: report.deviceLoss.fallback ? { frameFailures: report.deviceLoss.fallback.frameFailures, drawn: report.deviceLoss.fallback.drawn } : null }));
  if (report.webglLoss) console.log('webgl context loss:', JSON.stringify({ status: report.webglLoss.status, reason: report.webglLoss.reason, framesToInactive: report.webglLoss.framesToInactive, framesToRestore: report.webglLoss.framesToRestore, frameFailures: report.webglLoss.frameFailures, after: report.webglLoss.after, drawn: report.webglLoss.drawn }));
  if (report.burst) console.log('gpu-burst:', JSON.stringify({ comparison: report.burst.comparison, receipt: report.burst.receipt, webgpu: report.burst.arms.webgpu?.status }));
  console.log(`[webgpu-parity] ${report.verdict} — report ${path.relative(ROOT, path.join(outDir, 'report.json'))}`);
  process.exit(failed ? 1 : incomplete ? 2 : 0);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(`[webgpu-parity] FAIL: ${error.stack || error.message}`);
    process.exit(1);
  });
}
