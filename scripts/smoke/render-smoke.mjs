#!/usr/bin/env node

import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { PNG } from 'pngjs';
import { analyzeFrameReadback, captureVisualRun, parseArgs as captureArgs } from '../visual/capture.mjs';
import { gpuLaunchArgs, launchChromium } from './support/chromium.mjs';
import { runDprChecks } from './support/dpr-checks.mjs';
import { startIsolatedServer } from './support/isolated-server.mjs';
import { prepareNightCapture } from './support/night-capture.mjs';
import { makeTempDir } from '../tests/support/tmp.mjs';

// Flags: `--boot` (CI) checks the Canvas World, Dashboard, panel and Village Strip.
// `--require-webgpu` also requires a successful hardware WebGPU capture.
// `--sound` adds the sound-control matrix, minutes on a software renderer;
// `--shots=<dir>` also copies its screenshots there (implies `--sound`).
const VIEWPORT = { width: 1440, height: 900 };
const STEP_TIMEOUT_MS = process.env.CI ? 30_000 : 8_000;
const REQUIRE_WEBGPU = process.argv.includes('--require-webgpu');
const BOOT_ONLY = process.argv.includes('--boot');

const artifactDir = makeTempDir('claudeville-render-');
const diagnostics = {
  status: 'running',
  baseUrl: null,
  port: null,
  viewport: VIEWPORT,
  ladderLevel: null,
  captures: {},
  consoleErrors: [],
  consoleWarnings: [],
  pageErrors: [],
  failedRequests: [],
  fpsSample: null,
  backends: {},
  modeTimings: {},
  failure: null,
};

function oneLine(error) {
  const message = String(error?.stack || error?.message || error || 'unknown failure')
    .replace(/[\r\n]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return message.slice(0, 2_000) || 'unknown failure';
}

async function timedStep(name, operation) {
  const startedAt = performance.now();
  try {
    return await operation();
  } catch (error) {
    const browserContext = [
      ...diagnostics.consoleErrors,
      ...diagnostics.consoleWarnings,
      ...diagnostics.pageErrors,
    ].slice(-3).join(' | ');
    throw new Error(
      `${name} failed: ${oneLine(error)}${browserContext ? `; browser: ${browserContext}` : ''}`,
    );
  } finally {
    diagnostics.modeTimings[name] = Math.round(performance.now() - startedAt);
  }
}

// ------------------------------------------------------------ sound (7.1) ----
// The sound control's states at 1280 and 1440 on fresh profiles, in a
// browser that requires a gesture before audio (so `armed` is real):
// off → the first-ever click opens the SOUND panel's presets → Town band
// (playing) → hushed; armed (a stored enable, no click yet); playing with no
// agents (the band on an empty island). Every state: a screenshot, `#topbarSoundToggle`
// at the same box as when off (0 px shift) and `.topbar__center` never
// overflowing at 1440 with three attention buckets showing. At 1280 the
// three buckets already overflow the centre at HEAD (130 px; a maintainer
// finding, no density change in this wave), so there the sound group must
// keep one box in every state and the overflow stay within HEAD's plus the
// 16 px the 44 px group adds over the old 28 px note. Then the keyboard
// walk (7.6): 14 Tabs from `#topbarChronicle` visit ≥ 5 top-bar controls
// without changing the selected agent, the presets are a radiogroup
// "Listen to" of 4 radios, the volume carries `aria-valuetext`, and `M`
// toggles sound in World and Dashboard.
const SOUND_VIEWPORTS = [1280, 1440];
const SOUND_GESTURE_ARGS = ['--autoplay-policy=user-gesture-required'];
// `.topbar__center` overflow at 1280 with three attention buckets at the
// Wave-6 HEAD (29fc9ad), and what the fixed 44 px sound group may add to it.
const CENTER_OVERFLOW_1280_HEAD_PX = 130;
const SOUND_GROUP_GROWTH_PX = 44 - 28;
const shotsArg = process.argv.find(arg => arg.startsWith('--shots='));
const SOUND_SHOTS_DIR = shotsArg ? path.resolve(shotsArg.slice('--shots='.length)) : null;
const RUN_SOUND = process.argv.includes('--sound') || SOUND_SHOTS_DIR !== null;

async function soundPage(browser, baseUrl, width, { scenario = null, storage = null } = {}) {
  const context = await browser.newContext({ viewport: { width, height: 900 }, reducedMotion: 'reduce' });
  // Playwright's evaluate carries a synthetic user activation, which would
  // start a stored enable on its own; `navigator.userActivation` reports
  // trusted input only, as for a real visitor (browser-lifecycle.mjs does
  // the same for its armed chip).
  await context.addInitScript(() => {
    let active = false;
    const mark = (event) => { if (event.isTrusted) active = true; };
    window.addEventListener('pointerdown', mark, true);
    window.addEventListener('keydown', mark, true);
    Object.defineProperty(Navigator.prototype, 'userActivation', {
      configurable: true,
      get: () => ({ hasBeenActive: active, isActive: active }),
    });
  });
  if (storage) {
    await context.addInitScript((entries) => {
      if (sessionStorage.getItem('render-smoke-seeded')) return;
      for (const [key, value] of Object.entries(entries)) localStorage.setItem(key, value);
      sessionStorage.setItem('render-smoke-seeded', '1');
    }, storage);
  }
  const page = await context.newPage();
  page.setDefaultTimeout(STEP_TIMEOUT_MS);
  page.on('console', (message) => {
    if (message.type() === 'error') diagnostics.consoleErrors.push(`[sound ${width}] ${message.text()}`);
  });
  page.on('pageerror', error => diagnostics.pageErrors.push(`[sound ${width}] ${oneLine(error)}`));
  await page.goto(`${baseUrl}/?sim=1${scenario ? `&scenario=${scenario}` : ''}`, { waitUntil: 'domcontentloaded', timeout: 12_000 });
  await page.waitForFunction(() => window.__claudeVilleApp?._bootState === 'ready' && Boolean(document.getElementById('topbarSoundToggle')));
  await page.waitForFunction(() => typeof window.__claudevilleAudio === 'function');
  return { context, page };
}

async function soundGeometry(page) {
  return page.evaluate(() => {
    const box = el => (el ? (({ x, y, width, height }) => ({ x, y, width, height }))(el.getBoundingClientRect()) : null);
    const center = document.querySelector('.topbar__center');
    return {
      state: document.getElementById('topbarSoundToggle')?.getAttribute('data-sound-state') ?? null,
      toggle: box(document.getElementById('topbarSoundToggle')),
      group: box(document.querySelector('.topbar__sound')),
      centerOverflow: center ? center.scrollWidth - center.clientWidth : null,
      counts: document.querySelector('.topbar__badges')?.textContent.trim().replace(/\s+/g, ' ') ?? null,
    };
  });
}

// A sound control click that holds at 3 FPS. Playwright's own stable check
// wants the box unchanged across two animation frames; on a loaded host the
// World renders in 150-480 ms long tasks with 2-4 s gaps between frames, so
// the click spent its 8 s step waiting for frames and timed out on whichever
// control came first (the boxes themselves hold still from before boot-ready). The page's timers keep running when
// frames do not: wait until the control is enabled and two timer polls (run
// late under load, so naturally spaced) read one box, then click it without
// the frame-based check. Still a trusted click at the control's centre, the
// gesture sound needs. soundPage also waits for the sound controller's
// boot-idle build, the readiness the sound controls really depend on (under
// load that idle slot fires at its 4 s deadline as one more long task).
let settleCount = 0;
async function settledClick(page, selector) {
  const token = `${selector}#${++settleCount}`;
  await page.waitForFunction(([sel, key0]) => {
    const el = document.querySelector(sel);
    const r = el?.getBoundingClientRect();
    if (!el || el.disabled || !r || r.width === 0 || el.checkVisibility?.() === false) return false;
    const key = `${r.x},${r.y},${r.width},${r.height}`;
    const memo = (window.__renderSmokeSettle ??= {});
    const prev = memo[key0];
    memo[key0] = { key };
    return prev?.key === key;
  }, [selector, token], { polling: 200 });
  await page.locator(selector).click({ force: true });
}

async function waitSoundState(page, state, timeout = STEP_TIMEOUT_MS) {
  await page.waitForFunction(want => document.getElementById('topbarSoundToggle')?.getAttribute('data-sound-state') === want, state, { timeout });
}

// Boot and audio can be ready while the world still shows the opening fill.
// Check the world portion of the exact screenshot we save. On mobile the
// bottom sheet shrinks that portion, and its text must not count as scenery.
async function worldShot(page, file) {
  await page.waitForFunction(() => {
    const r = window.__claudeVilleApp?.renderer;
    const stack = document.querySelector('#characterMode[data-world-ready] > #worldStack');
    return stack && getComputedStyle(stack).opacity === '1' && r?.presentGeneration > 0
      && !r._firstFrameReason && !r._revealSnapshotPending;
  }, null, { timeout: 60_000 });
  const deadline = performance.now() + 15_000;
  let guard;
  do {
    const bounds = await page.locator('#worldStack').boundingBox();
    assert.ok(bounds?.width > 0 && bounds.height > 0, `${file}: missing world viewport`);
    const bytes = await page.screenshot({ scale: 'css' });
    const png = PNG.sync.read(bytes);
    guard = analyzeFrameReadback(png.data, png.width, png.height, bounds);
    if (guard.ok) {
      fs.writeFileSync(path.join(artifactDir, file), bytes);
      return;
    }
    await page.waitForTimeout(100);
  } while (performance.now() < deadline);
  throw new Error(`${file}: world did not present usable pixels: ${guard.reason}`);
}

async function soundShot(page, name) {
  const file = `sound-${name}.png`;
  await worldShot(page, file);
  if (SOUND_SHOTS_DIR) {
    fs.mkdirSync(SOUND_SHOTS_DIR, { recursive: true });
    fs.copyFileSync(path.join(artifactDir, file), path.join(SOUND_SHOTS_DIR, file));
  }
}

// 0 px shift of the toggle, and the centre's overflow: none at 1440; at 1280
// the same as the base state's and within HEAD's + the sound group's growth.
function assertSameBox(base, now, label, width) {
  assert.ok(now.toggle && base.toggle, `${label}: #topbarSoundToggle missing`);
  const shift = Math.max(Math.abs(now.toggle.x - base.toggle.x), Math.abs(now.toggle.y - base.toggle.y), Math.abs(now.toggle.width - base.toggle.width));
  assert.equal(shift, 0, `${label}: #topbarSoundToggle moved ${shift} px (${JSON.stringify(base.toggle)} → ${JSON.stringify(now.toggle)})`);
  assert.ok(now.centerOverflow != null, `${label}: no .topbar__center`);
  if (width > 1280) {
    assert.ok(now.centerOverflow <= 0, `${label}: .topbar__center overflows by ${now.centerOverflow} px`);
  } else {
    // The centre's width also follows the left cluster's live text (the FPS
    // readout's digits move it by a glyph), so sound's share is judged by
    // the sound group itself: the same box in every state.
    const group = ['x', 'width'].map(k => Math.abs((now.group?.[k] ?? NaN) - (base.group?.[k] ?? NaN)));
    assert.ok(group.every(d => d === 0), `${label}: .topbar__sound moved or resized (${JSON.stringify(base.group)} → ${JSON.stringify(now.group)})`);
    assert.ok(now.centerOverflow <= CENTER_OVERFLOW_1280_HEAD_PX + SOUND_GROUP_GROWTH_PX, `${label}: .topbar__center overflows by ${now.centerOverflow} px, over HEAD's ${CENTER_OVERFLOW_1280_HEAD_PX} + ${SOUND_GROUP_GROWTH_PX}`);
  }
  return shift;
}

// Three attention buckets on the top bar: the many-waiting fixture's waits,
// plus one errored and one rate-limited agent.
async function showThreeBuckets(page) {
  const waiting = await page.evaluate(() => {
    const app = window.__claudeVilleApp;
    const [a, b, ...remaining] = app.world.agents.values();
    app.world.updateAgent(a.id, { status: 'errored' });
    app.world.updateAgent(b.id, { status: 'rate_limited' });
    return remaining.length;
  });
  await page.waitForFunction(expected => Object.entries(expected).every(([bucket, count]) => {
    const part = document.querySelector(`.topbar__attn-part--${bucket}`);
    const number = part?.querySelector('.topbar__kpi-num');
    if (!number || part.hidden || number.textContent !== String(count)) return false;
    const { width, height } = number.getBoundingClientRect();
    return width > 0 && height > 0
      && number.checkVisibility({ opacityProperty: true, visibilityProperty: true });
  }), { 'needs-you': waiting, error: 1, limit: 1 });
}

// NE P0.2 — pin FULL and settle rooms before dusk/night captures; day stays instant.
async function recordCaptureState(name, page) {
  const capture = await prepareNightCapture(page);
  diagnostics.captures[name] = {
    phase: capture.phase,
    pinned: capture.pinned,
    ladderLevel: capture.ladderLevel,
    postFxLevel: capture.postFxLevel,
    settled: capture.settled,
    reason: capture.reason,
    waitedMs: capture.waitedMs,
    workingTotal: capture.workingTotal,
  };
  if (diagnostics.ladderLevel === null && capture.ladderLevel !== null) {
    diagnostics.ladderLevel = capture.ladderLevel;
  }
  return capture;
}

async function soundStates(browser, baseUrl, width) {
  const rows = [];
  let offBase = null;
  const record = (name, geometry, shift) => rows.push({ state: name, sound: geometry.state, shiftPx: shift, centerOverflowPx: geometry.centerOverflow, toggle: geometry.toggle, groupWidth: geometry.group?.width ?? null });
  {
    const { context, page } = await soundPage(browser, baseUrl, width, { scenario: 'many-waiting' });
    try {
      await showThreeBuckets(page);
      await recordCaptureState(`sound-${width}-many-waiting`, page);
      const base = await soundGeometry(page);
      offBase = base;
      assert.equal(base.state, 'off', `fresh profile: data-sound-state ${base.state}`);
      assert.equal(base.group?.width, 44, `.topbar__sound is ${base.group?.width} px wide, want 44`);
      record('off', base, assertSameBox(base, base, `${width} off`, width));
      await soundShot(page, `off-${width}`);

      await settledClick(page, '#topbarSoundToggle');
      await page.locator('#soundPanel').waitFor({ state: 'visible' });
      const open = await soundGeometry(page);
      assert.equal(open.state, 'off', 'the first-ever click opens the presets and picks none');
      record('popover open', open, assertSameBox(base, open, `${width} popover open`, width));
      await soundShot(page, `popover-${width}`);

      await settledClick(page, '#soundPresets [role="radio"][data-preset="townBand"]');
      await waitSoundState(page, 'playing');
      const playingOpen = await soundGeometry(page);
      record('playing, popover open', playingOpen, assertSameBox(base, playingOpen, `${width} playing (open)`, width));
      await soundShot(page, `playing-popover-${width}`);
      await page.keyboard.press('Escape');
      await page.locator('#soundPanel').waitFor({ state: 'hidden' });
      const playing = await soundGeometry(page);
      record('playing', playing, assertSameBox(base, playing, `${width} playing`, width));
      await soundShot(page, `playing-${width}`);

      await settledClick(page, '#topbarSoundMenu');
      await settledClick(page, '#soundHush');
      await waitSoundState(page, 'hushed');
      const hushed = await soundGeometry(page);
      record('hushed', hushed, assertSameBox(base, hushed, `${width} hushed`, width));
      await soundShot(page, `hushed-${width}`);
      await page.keyboard.press('Escape');
    } finally {
      await context.close();
    }
  }
  {
    // A stored enable before any gesture: armed until the first click.
    const { context, page } = await soundPage(browser, baseUrl, width, { scenario: 'many-waiting', storage: { 'claudeville.sound.enabled': 'true', 'claudeville.sound.mode': 'bgm' } });
    try {
      await showThreeBuckets(page);
      await waitSoundState(page, 'armed');
      await recordCaptureState(`sound-${width}-armed`, page);
      const armed = await soundGeometry(page);
      record('armed', armed, assertSameBox(offBase, armed, `${width} armed`, width));
      await soundShot(page, `armed-${width}`);
    } finally {
      await context.close();
    }
  }
  {
    // No agents: the Town band plays on an empty island.
    const { context, page } = await soundPage(browser, baseUrl, width, { scenario: 'no-agents' });
    try {
      await settledClick(page, '#topbarSoundToggle');
      await settledClick(page, '#soundPresets [role="radio"][data-preset="townBand"]');
      await page.keyboard.press('Escape');
      await waitSoundState(page, 'playing');
      await recordCaptureState(`sound-${width}-no-agents`, page);
      const empty = await soundGeometry(page);
      // Another fixture (no agents, so no buckets): the toggle's box only.
      const shift = Math.max(Math.abs(empty.toggle.x - offBase.toggle.x), Math.abs(empty.toggle.y - offBase.toggle.y), Math.abs(empty.toggle.width - offBase.toggle.width));
      record('playing, no agents', empty, shift);
      assert.equal(shift, 0, `${width}: #topbarSoundToggle moved ${shift} px between off and playing with no agents`);
      assert.ok(empty.centerOverflow <= 0, `${width} playing, no agents: .topbar__center overflows by ${empty.centerOverflow} px`);
      await soundShot(page, `playing-no-agents-${width}`);
    } finally {
      await context.close();
    }
  }
  return rows;
}

async function keyboardWalk(browser, baseUrl) {
  const { context, page } = await soundPage(browser, baseUrl, 1440);
  try {
    const selected = () => page.evaluate(() => document.body.getAttribute('data-cv-selected'));
    const before = await selected();
    const focused = await page.evaluate(() => {
      const button = document.getElementById('topbarChronicle');
      button?.focus();
      return Boolean(button && document.activeElement === button);
    });
    assert.ok(focused, 'keyboard walk starts with focus on Chronicle');
    const visited = [];
    for (let i = 0; i < 14; i++) {
      await page.keyboard.press('Tab');
      visited.push(await page.evaluate(() => {
        const el = document.activeElement;
        return el?.closest?.('.topbar') ? (el.id || el.getAttribute('aria-label') || el.className) : null;
      }));
    }
    const distinct = [...new Set(visited.filter(Boolean))];
    assert.ok(distinct.length >= 5, `14 Tabs from #topbarChronicle visited ${distinct.length} top-bar controls (${distinct.join(', ')}), want ≥ 5`);
    assert.equal(await selected(), before, 'the keyboard walk changed the selected agent');

    await settledClick(page, '#topbarSoundToggle');
    await page.locator('#soundPanel').waitFor({ state: 'visible' });
    const aria = await page.evaluate(() => {
      const group = document.querySelector('#soundPanel [role="radiogroup"]');
      const volume = document.querySelector('#soundVolume');
      return {
        label: group?.getAttribute('aria-label') ?? null,
        radios: group ? group.querySelectorAll('[role="radio"]').length : 0,
        focused: document.activeElement?.getAttribute('role') ?? null,
        dialog: document.getElementById('soundPanel')?.getAttribute('role') ?? null,
        valuetext: volume?.getAttribute('aria-valuetext') ?? null,
      };
    });
    assert.equal(aria.dialog, 'dialog', 'the SOUND panel is a dialog');
    assert.equal(aria.label, 'Listen to', `the presets radiogroup is labelled ${aria.label}`);
    assert.equal(aria.radios, 4, `the presets radiogroup has ${aria.radios} radios`);
    assert.equal(aria.focused, 'radio', 'the panel opens with focus on a preset radio');
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('Space');
    const volumeText = await page.evaluate(() => document.querySelector('#soundVolume')?.getAttribute('aria-valuetext') ?? null);
    assert.match(String(volumeText), /^(\d+ of 10|Off)$/, `the volume's aria-valuetext is ${volumeText}`);
    await page.keyboard.press('Escape');

    const enabled = () => page.evaluate(() => Boolean(window.__claudevilleAudio?.()?.enabled));
    const pressM = async () => {
      await page.evaluate(() => document.activeElement?.blur?.());
      await page.keyboard.press('m');
      await page.waitForTimeout(300);
      return enabled();
    };
    const world = [await enabled(), await pressM(), await pressM()];
    await page.locator('#btnModeDashboard').click();
    await page.waitForFunction(() => window.__claudeVilleApp?.modeManager?.getCurrentMode?.() === 'dashboard');
    const dashboard = [await enabled(), await pressM(), await pressM()];
    assert.ok(world[1] !== world[0] && world[2] === world[0], `M in World: enabled ${world.join(' → ')}`);
    assert.ok(dashboard[1] !== dashboard[0] && dashboard[2] === dashboard[0], `M in Dashboard: enabled ${dashboard.join(' → ')}`);
    return { visited: distinct, aria: { ...aria, volumeText }, m: { world, dashboard } };
  } finally {
    await context.close();
  }
}

async function mobileTouch(browser, baseUrl) {
  const viewport = { width: 390, height: 844 };
  const context = await browser.newContext({ viewport, isMobile: true, hasTouch: true, reducedMotion: 'reduce' });
  try {
    const page = await context.newPage();
    page.setDefaultTimeout(20_000);
    page.on('console', message => {
      if (message.type() === 'error') diagnostics.consoleErrors.push(`[mobile] ${message.text()}`);
    });
    page.on('pageerror', error => diagnostics.pageErrors.push(`[mobile] ${oneLine(error)}`));
    const recordFailure = (request, reason) => diagnostics.failedRequests.push({
      method: request.method(),
      url: request.url(),
      error: `[mobile] ${reason}`,
    });
    page.on('requestfailed', request => recordFailure(request, request.failure()?.errorText || 'unknown request failure'));
    page.on('response', response => {
      if (response.status() >= 400) recordFailure(response.request(), `HTTP ${response.status()}`);
    });

    await page.goto(`${baseUrl}/m/?sim=1&scenario=perf-1-agents`);
    assert.equal(await page.evaluate(() => document.documentElement.dataset.cvProfile), 'mobile');
    await page.waitForFunction(() => window.__claudeVilleApp?._bootState === 'ready');
    const panel = page.locator('#activityPanel');
    await panel.waitFor({ state: 'hidden' });
    await page.locator('#sidebarToggle').tap();
    await page.locator('#sidebar[data-cv-drawer="open"] .sidebar__agent-select[aria-pressed="false"]:visible').first().tap();
    await panel.waitFor({ state: 'visible' });
    await page.locator('#sidebar[data-cv-drawer="closed"]').waitFor();
    await worldShot(page, 'mobile-panel.png');
    await page.locator('#panelClose').tap();
    await panel.waitFor({ state: 'hidden' });
    await page.waitForFunction(() => !document.body.hasAttribute('data-cv-selected'));
    diagnostics.mobileTouch = { viewport, profile: 'mobile', panelOpenedAndClosed: true };
  } finally {
    await context.close();
  }
}

// The World the owner sees. `#worldStack` screenshots black under headless
// WebGPU, so this goes through the visual capture's GPU readback, which also
// throws when the backend is not WebGPU.
async function webgpuWorld(baseUrl) {
  const browser = await launchChromium({ headless: true, args: gpuLaunchArgs() });
  let adapter;
  try {
    const page = await browser.newPage();
    await page.route('**/__gpu-probe', route => route.fulfill({ contentType: 'text/html', body: '<!doctype html>' }));
    await page.goto(`${baseUrl}/__gpu-probe`);
    adapter = await page.evaluate(async () => {
      const found = await navigator.gpu?.requestAdapter();
      return Boolean(found) && !(found.info?.isFallbackAdapter ?? found.isFallbackAdapter);
    });
  } finally {
    await browser.close();
  }
  if (!adapter) {
    console.log('render smoke: no hardware WebGPU adapter here; the World is checked on Canvas only');
    diagnostics.backends.webgpu = 'no adapter';
    return;
  }
  const out = path.join(artifactDir, 'webgpu');
  const { cases } = await captureVisualRun(captureArgs([
    '--case=readme-showcase:12:clear:1', `--sizes=${VIEWPORT.width}x${VIEWPORT.height}`, `--url=${baseUrl}`, `--out=${out}`,
  ]));
  const [{ caseId, backend }] = cases;
  const meta = JSON.parse(fs.readFileSync(path.join(out, caseId, 'meta.json'), 'utf8'));
  diagnostics.pageErrors.push(...meta.pageErrors.map(message => `[webgpu] ${message}`));
  fs.copyFileSync(path.join(out, caseId, 'composite.png'), path.join(artifactDir, 'world-webgpu.png'));
  diagnostics.backends.webgpu = backend;
}

async function run() {
  let server = null;
  let browser = null;
  let failure = null;
  const startedAt = performance.now();

  try {
    server = await startIsolatedServer();
    diagnostics.baseUrl = server.baseUrl;
    diagnostics.port = server.port;

    browser = await launchChromium({ headless: true });
    const context = await browser.newContext({
      viewport: VIEWPORT,
      reducedMotion: 'reduce',
    });
    // A separate tab holds real history while the simulator runs on the same
    // origin. This exercises actual IndexedDB and BroadcastChannel isolation.
    const history = await context.newPage();
    await history.route('**/__render-seed', route => route.fulfill({ contentType: 'text/html', body: '<title>History isolation probe</title>' }));
    await history.goto(`${server.baseUrl}/__render-seed`);
    const liveBefore = await history.evaluate(async () => {
      const { ChronicleStore } = await import('/src/infrastructure/ChronicleStore.js');
      const { SpendLedger } = await import('/src/application/SpendLedger.js');
      const store = new ChronicleStore();
      await store.put('meta', { key: 'founding', value: { identityKey: 'live:founder', ts: 1234 } });
      await store.put('meta', { key: `usageLedger:${new SpendLedger(null).date}`, value: { tokens: 456, cost: 12.34 } });
      await store.put('biographies', { identityKey: 'live:founder', lifetimeTokens: 456 });
      await store.put('affinities', { pairKey: 'live:a|live:b', score: 7 });
      const keys = ['claudeville.chronicle.captureLease', 'claudeville.biography.writeLease', 'claudeville.affinity.writeLease'];
      for (const key of keys) localStorage.setItem(key, JSON.stringify({ token: 'live-observer', expiresAt: Date.now() + 60000 }));
      window.liveMessages = [];
      store.channel.onmessage = event => window.liveMessages.push(event.data);
      window.readLiveHistory = async () => ({
        rows: await Promise.all(['meta', 'biographies', 'affinities'].map(name => new Promise((resolve, reject) => {
          const request = store.db.transaction(name).objectStore(name).getAll();
          request.onsuccess = () => resolve(request.result);
          request.onerror = () => reject(request.error);
        }))),
        leases: keys.map(key => localStorage.getItem(key)),
      });
      return window.readLiveHistory();
    });
    const page = await context.newPage();
    const usageRequests = [];
    page.on('request', request => {
      if (new URL(request.url()).pathname === '/api/usage') usageRequests.push(request.url());
    });
    page.setDefaultTimeout(STEP_TIMEOUT_MS);
    page.on('console', (message) => {
      if (message.type() === 'error') diagnostics.consoleErrors.push(message.text());
      if (message.type() === 'warning') diagnostics.consoleWarnings.push(message.text());
    });
    page.on('pageerror', (error) => {
      diagnostics.pageErrors.push(oneLine(error));
    });
    page.on('requestfailed', (request) => {
      diagnostics.failedRequests.push({
        method: request.method(),
        url: request.url(),
        error: request.failure()?.errorText || 'unknown request failure',
      });
    });
    page.on('response', (response) => {
      if (response.status() >= 400) {
        diagnostics.failedRequests.push({
          method: response.request().method(),
          url: response.url(),
          error: `HTTP ${response.status()}`,
        });
      }
    });

    async function assertFpsCounter(idle = false) {
      await page.locator('#statFps').waitFor({ state: 'visible' });
      await page.waitForFunction(expectedIdle => {
        const text = document.getElementById('statFps')?.textContent;
        return expectedIdle ? text === 'FPS idle' : /^\d+ FPS$/.test(text);
      }, idle);
      assert.equal(await page.locator('#statQuotaWrap').count(), 0);
    }

    // The explicit Canvas pass: the fallback World, then the shell around it.
    await timedStep('world', async () => {
      await page.goto(`${server.baseUrl}/?sim=1&renderer=canvas`, {
        waitUntil: 'domcontentloaded',
        timeout: 12_000,
      });
      await page.waitForFunction(() => (
        window.__claudeVilleApp?._bootState === 'ready'
        && window.__claudeVilleApp?.world?.agents?.size > 0
      ));
      await page.locator('#worldCanvas').waitFor({ state: 'visible' });
      await page.evaluate(async () => {
        const { eventBus } = await import('/src/domain/events/DomainEvent.js');
        window.__claudeVilleRenderSmokeFps = null;
        eventBus.on('fps:updated', (fps) => {
          if (Number.isFinite(fps)) window.__claudeVilleRenderSmokeFps = fps;
        });
      });
      await page.waitForFunction(() => Number.isFinite(window.__claudeVilleRenderSmokeFps));
      diagnostics.fpsSample = await page.evaluate(() => window.__claudeVilleRenderSmokeFps);
      await assertFpsCounter();
      diagnostics.backends.canvas = await page.evaluate(() => window.__claudeVilleApp.renderer.worldRendererMode);
      assert.equal(diagnostics.backends.canvas, 'canvas');
      assert.equal(await page.evaluate(() => document.getElementById('statFps').textContent === `${window.__claudeVilleRenderSmokeFps} FPS`), true);
      await recordCaptureState('world', page);
      await worldShot(page, 'world.png');
    });

    await timedStep('dashboard', async () => {
      await page.locator('#btnModeDashboard').click();
      await page.waitForFunction(() => (
        window.__claudeVilleApp?.modeManager?.getCurrentMode?.() === 'dashboard'
      ));
      await page.locator('#dashboardMode').waitFor({ state: 'visible' });
      await page.locator('.dash-card__select').first().waitFor({ state: 'visible' });
      await assertFpsCounter(true);
      await page.screenshot({ path: path.join(artifactDir, 'dashboard.png') });
    });

    // Product contract: selecting a card in Dashboard mode records the selection
    // (aria-pressed) but the Activity Panel only opens once World mode is active
    // again (ActivityPanel._onAgentSelected defers while _viewMode === 'dashboard').
    await timedStep('select', async () => {
      const firstAgent = page.locator('.dash-card__select').first();
      await firstAgent.click();
      await page.waitForFunction(() => (
        document.querySelector('.dash-card__select[aria-pressed="true"]') !== null
      ));
    });

    await timedStep('panel', async () => {
      await page.locator('#btnModeCharacter').click();
      await page.waitForFunction(() => (
        window.__claudeVilleApp?.modeManager?.getCurrentMode?.() === 'character'
      ));
      await page.locator('#worldCanvas').waitFor({ state: 'visible' });
      await page.waitForFunction(() => {
        const panel = document.getElementById('activityPanel');
        return !!panel && panel.style.display !== 'none' && panel.getBoundingClientRect().width > 0;
      });
      await assertFpsCounter();
      await recordCaptureState('panel', page);
      await worldShot(page, 'panel.png');
    });

    if (!BOOT_ONLY) {
      await timedStep('deselect', async () => {
        await page.locator('#panelClose').click();
        await page.waitForFunction(() => document.getElementById('activityPanel')?.style.display === 'none');
        await page.waitForFunction(() => !document.body.hasAttribute('data-cv-selected'));
        await page.locator('#worldCanvas').waitFor({ state: 'visible' });
      });

      await timedStep('simulation-isolation', async () => {
        await page.evaluate(async () => {
          const { AgentBiography } = await import('/src/domain/value-objects/AgentBiography.js');
          const app = window.__claudeVilleApp;
          const store = app.chronicleStore;
          if (!app.simMode || store.dbName === 'claudeville-chronicle' || app.latestUsage != null) {
            throw new Error('Simulator acquired live storage or usage');
          }
          // Drive the actual observers with nonzero counters, then inspect their
          // persisted output while another tab holds live history and leases.
          const agent = app.world.agents.values().next().value;
          const ledger = app.spendLedger;
          ledger.sample();
          const before = { ...ledger.today };
          app.world.updateAgent(agent.id, {
            tokens: { ...agent.tokens, input: agent.tokens.input + 1234, totalInput: agent.tokens.totalInput + 1234 },
            cost: { ...agent.cost, usd: (Number(agent.cost) || 0) + 2.5 },
          });
          await ledger.flush();
          const saved = await store.getMeta(`usageLedger:${ledger.date}`);
          if (!(saved?.tokens >= before.tokens + 1234 && saved?.cost >= before.cost + 2.5)) {
            throw new Error('Simulator did not persist nonzero observed spend');
          }
          await app.biographyService._foundingPromise;
          await app.biographyService._drainMutations();
          await app.biographyService.flush();
          const founding = await store.getFounding();
          const biography = await store.getBiography(AgentBiography.identityKeyFor(agent));
          if (!founding || founding.identityKey === 'live:founder' || !(biography?.lifetimeTokens >= 1234)) {
            throw new Error('Simulator did not persist its own founding and token biography');
          }
          await store.putAffinities([{ pairKey: 'sim:a|sim:b', score: 999 }]);
        });
        assert.deepEqual(await history.evaluate(() => window.readLiveHistory()), liveBefore);
        assert.deepEqual(await history.evaluate(() => window.liveMessages), []);
        assert.deepEqual(usageRequests, []);
        diagnostics.simulationIsolation = 'live history, leases, broadcast and usage preserved';
      });

      await timedStep('settings-watchtowers', async () => {
        await settledClick(page, 'button[aria-label="Open settings"]');
        const watchtowers = page.locator('.settings-section--watchtowers');
        await watchtowers.waitFor({ state: 'visible' });
        await page.locator('.settings-section--watchtowers .settings-provider').first().waitFor({ state: 'visible' });
        const info = await watchtowers.evaluate((section) => ({
          providerCount: section.querySelectorAll('.settings-provider').length,
          text: section.textContent || '',
        }));
        assert.ok(info.providerCount > 0, `Watchtowers rendered ${info.providerCount} providers`);
        assert.equal(info.text.includes('No providers were reported.'), false, 'Watchtowers reported empty providers');
        assert.equal(info.text.includes('Provider health is unavailable.'), false, 'Watchtowers reported unavailable health');
        await page.keyboard.press('Escape');
        await watchtowers.waitFor({ state: 'hidden' });
        diagnostics.watchtowers = { providerCount: info.providerCount };
      });

      if (RUN_SOUND) {
        await timedStep('sound-states', async () => {
          const soundBrowser = await launchChromium({ headless: true, args: SOUND_GESTURE_ARGS });
          try {
            diagnostics.soundStates = {};
            for (const width of SOUND_VIEWPORTS) diagnostics.soundStates[width] = await soundStates(soundBrowser, server.baseUrl, width);
            diagnostics.keyboardWalk = await keyboardWalk(soundBrowser, server.baseUrl);
          } finally {
            await soundBrowser.close();
          }
        });
      }

      await timedStep('mobile-touch', () => mobileTouch(browser, server.baseUrl));
      await timedStep('dpr-scaling', () => runDprChecks({ browser, baseUrl: server.baseUrl }));
    } else {
      await timedStep('mobile-touch', () => mobileTouch(browser, server.baseUrl));
    }

    // Boot and pixel-guard Village Strip in both --boot and full runs.
    await timedStep('strip', async () => {
      const panelVisible = await page.locator('#activityPanel').isVisible().catch(() => false);
      if (panelVisible) {
        await page.locator('#panelClose').click();
        await page.waitForFunction(() => document.getElementById('activityPanel')?.style.display === 'none');
      }
      await page.waitForLoadState('networkidle').catch(() => {});
      await page.setViewportSize({ width: VIEWPORT.width, height: 240 });
      await page.goto(`${server.baseUrl}/strip/?sim=1&renderer=canvas`, { waitUntil: 'domcontentloaded' });
      await page.waitForFunction(() => {
        const app = window.__claudeVilleApp;
        return app?._bootState === 'ready' && app.renderer?.stripProfile && app.world?.agents?.size > 0;
      });
      await page.locator('#worldCanvas').waitFor({ state: 'visible' });
      diagnostics.backends.strip = await page.evaluate(() => window.__claudeVilleApp.renderer.worldRendererMode);
      assert.equal(diagnostics.backends.strip, 'canvas');
      await recordCaptureState('strip', page);
      await worldShot(page, 'strip.png');
    });
    if (!BOOT_ONLY || REQUIRE_WEBGPU) await timedStep('webgpu-world', () => webgpuWorld(server.baseUrl));
    if (REQUIRE_WEBGPU) assert.equal(diagnostics.backends.webgpu, 'webgpu', 'Hardware WebGPU required');

    const browserFailures = [
      ...diagnostics.consoleErrors.map(message => `console error: ${message}`),
      ...diagnostics.pageErrors.map(message => `page error: ${message}`),
      ...diagnostics.failedRequests.map(request => (
        `failed request: ${request.method} ${request.url} (${request.error})`
      )),
    ];
    if (browserFailures.length) {
      throw new Error(browserFailures.join(' | '));
    }
    diagnostics.status = 'ok';
  } catch (error) {
    failure = error;
    diagnostics.status = 'failed';
    diagnostics.failure = oneLine(error);
  } finally {
    diagnostics.durationMs = Math.round(performance.now() - startedAt);
    try {
      await browser?.close();
    } catch (error) {
      failure ||= error;
      diagnostics.status = 'failed';
      diagnostics.failure ||= `Browser cleanup failed: ${oneLine(error)}`;
    }
    try {
      await server?.stop();
    } catch (error) {
      failure ||= error;
      diagnostics.status = 'failed';
      diagnostics.failure ||= `Server cleanup failed: ${oneLine(error)}`;
    }
    fs.writeFileSync(
      path.join(artifactDir, 'diagnostics.json'),
      `${JSON.stringify(diagnostics, null, 2)}\n`,
    );
  }

  console.log(`render smoke artifacts: ${artifactDir}`);
  if (failure) {
    console.error(`render smoke failed: ${diagnostics.failure || oneLine(failure)}`);
    process.exitCode = 1;
    return;
  }
  console.log(`render smoke passed in ${diagnostics.durationMs}ms`);
}

run().catch((error) => {
  diagnostics.status = 'failed';
  diagnostics.failure = oneLine(error);
  fs.writeFileSync(
    path.join(artifactDir, 'diagnostics.json'),
    `${JSON.stringify(diagnostics, null, 2)}\n`,
  );
  console.log(`render smoke artifacts: ${artifactDir}`);
  console.error(`render smoke failed: ${diagnostics.failure}`);
  process.exitCode = 1;
});
