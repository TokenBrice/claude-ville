#!/usr/bin/env node
// Cold World load on a real GPU: how long a browser with no saved terrain
// waits for its first World frame, and how long a resize during that wait can
// hold the page. Every load runs in a fresh browser context, so IndexedDB is
// empty and the whole terrain bakes.
//
//   - still load: navigation to `world:first-frame` (the reveal, when the
//     World covers its loading bands), at most FIRST_FRAME_LIMIT_MS;
//   - resized load: the viewport changes size every RESIZE_EVERY_MS from the
//     first bake slice to the first frame. No main-thread task holds the page
//     longer than LONG_TASK_LIMIT_MS before the terrain lands. The first
//     frame's own draw (sprites, uploads) follows in the landing task; the
//     longest whole task is printed, not gated.
//
// Other work on the machine only ever lengthens a load, so each one repeats:
// the fastest still load is held to its limit, and every resized load to
// theirs (a freeze in one of them is a freeze). The spread is printed.
//
// Usage: node scripts/smoke/cold-load.mjs [--repeat=<n>] [--url=<server>]
// Exit: 0 within both limits, 1 over a limit or a failed load, 2 when there is
// no hardware GPU to measure on (nothing was measured).
import { availableParallelism, loadavg } from 'node:os';
import { parseArgs } from 'node:util';
import { launchBenchBrowser, resolveServer } from './support/world-bench.mjs';

const FIRST_FRAME_LIMIT_MS = 5000;
const LONG_TASK_LIMIT_MS = 500;
const RESIZE_EVERY_MS = 150;
const VIEWPORT = { width: 1920, height: 1080 };
const RESIZED = { width: 1880, height: 1040 };
const LOAD_TIMEOUT_MS = 90_000;

const { values: args } = parseArgs({ options: {
  repeat: { type: 'string', default: '3' },
  url: { type: 'string', default: process.env.CLAUDEVILLE_URL },
} });
const repeat = Number(args.repeat);
if (!Number.isInteger(repeat) || repeat < 1) throw new Error('--repeat must be a positive integer');

// Runs in the page before its own scripts.
function installProbe() {
  const probe = window.__coldLoad = { tasks: [], bakeStartMs: null, bakeEndMs: null, firstFrameMs: null };
  new PerformanceObserver(list => {
    for (const { startTime, duration } of list.getEntries()) probe.tasks.push({ startTime, duration });
  }).observe({ type: 'longtask', buffered: true });
  const watch = () => {
    const renderer = window.__claudeVilleApp?.renderer;
    if (probe.bakeStartMs === null && renderer?._terrainRestage) {
      probe.bakeStartMs = performance.now();
      const land = renderer._landTerrainBake;
      renderer._landTerrainBake = function (...landed) {
        probe.bakeEndMs ??= performance.now();
        return land.apply(this, landed);
      };
    }
    if (document.getElementById('characterMode')?.dataset.worldReady) probe.firstFrameMs = performance.now();
    else requestAnimationFrame(watch);
  };
  requestAnimationFrame(watch);
}

/** The WebGL renderer string of a hardware GPU, or null (none, or software). */
async function hardwareGpu(browser) {
  const page = await browser.newPage();
  const name = await page.evaluate(() => {
    const gl = document.createElement('canvas').getContext('webgl2');
    const info = gl?.getExtension('WEBGL_debug_renderer_info');
    return gl ? gl.getParameter(info ? info.UNMASKED_RENDERER_WEBGL : gl.RENDERER) : null;
  });
  await page.close();
  return name && !/swiftshader|llvmpipe|softpipe|software|basic render/i.test(name) ? name : null;
}

async function coldLoad(browser, baseUrl, { resize }) {
  const context = await browser.newContext({ viewport: VIEWPORT, deviceScaleFactor: 1 });
  try {
    const page = await context.newPage();
    await page.addInitScript(installProbe);
    await page.goto(`${baseUrl}/?sim=1&scenario=dense-24-agents`, { waitUntil: 'commit' });
    if (resize) {
      await page.waitForFunction(() => window.__coldLoad.bakeStartMs !== null, null, { timeout: LOAD_TIMEOUT_MS });
      const deadline = Date.now() + LOAD_TIMEOUT_MS;
      for (let i = 0; await page.evaluate(() => window.__coldLoad.firstFrameMs === null); i++) {
        if (Date.now() > deadline) throw new Error('no World frame while resizing');
        await page.setViewportSize(i % 2 ? VIEWPORT : RESIZED);
        await page.waitForTimeout(RESIZE_EVERY_MS);
      }
    }
    await page.waitForFunction(() => window.__coldLoad.firstFrameMs !== null, null, { timeout: LOAD_TIMEOUT_MS });
    // Long tasks are reported after they end.
    await page.waitForTimeout(100);
    const { tasks, bakeStartMs, bakeEndMs, firstFrameMs, backend, artifact } = await page.evaluate(() => {
      const { renderer } = window.__claudeVilleApp;
      return { ...window.__coldLoad, backend: renderer.worldRendererMode, artifact: { ...renderer._terrainArtifactStats } };
    });
    if (artifact.hits || !artifact.bakes) throw new Error(`not a cold load: ${JSON.stringify(artifact)}`);
    const during = tasks.filter(task => task.startTime + task.duration > bakeStartMs && task.startTime < bakeEndMs);
    return {
      backend, firstFrameMs,
      longestTaskMs: Math.max(0, ...during.map(task => task.duration)),
      longestHoldMs: Math.max(0, ...during.map(task => Math.min(task.duration, bakeEndMs - task.startTime))),
    };
  } finally {
    await context.close();
  }
}

function check(label, value, limit, loads) {
  const ok = value <= limit;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${label}: ${Math.round(value)} ms, limit ${limit} ms (all: ${loads.map(Math.round).join(', ')})`);
  return ok;
}

const browser = await launchBenchBrowser();
let server;
try {
  const gpu = await hardwareGpu(browser);
  if (!gpu) {
    console.error('cold-load: NOT MEASURED. This browser has no hardware GPU, and software rendering says nothing about the limits.');
    process.exitCode = 2;
  } else {
    server = await resolveServer(args.url);
    const still = [];
    const resized = [];
    for (let i = 0; i < repeat; i++) {
      still.push(await coldLoad(browser, server.baseUrl, { resize: false }));
      resized.push(await coldLoad(browser, server.baseUrl, { resize: true }));
    }
    console.log(`cold-load: ${gpu}, ${still[0].backend} World, ${VIEWPORT.width}x${VIEWPORT.height}, load average ${loadavg()[0].toFixed(1)} on ${availableParallelism()} threads`);
    const firstFrames = still.map(load => load.firstFrameMs);
    const holds = resized.map(load => load.longestHoldMs);
    const ok = [
      check('first World frame, fastest load', Math.min(...firstFrames), FIRST_FRAME_LIMIT_MS, firstFrames),
      check('longest task while resizing during the bake', Math.max(...holds), LONG_TASK_LIMIT_MS, holds),
    ];
    console.log(`     with the first frame's own draw: ${resized.map(load => Math.round(load.longestTaskMs)).join(', ')} ms`);
    if (ok.includes(false)) process.exitCode = 1;
  }
} finally {
  await browser.close();
  await server?.stop();
}
