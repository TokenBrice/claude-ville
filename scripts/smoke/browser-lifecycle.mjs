#!/usr/bin/env node

import assert from 'node:assert/strict';
import { gpuLaunchArgs, launchChromium } from './support/chromium.mjs';
import { resolveServer } from './support/world-bench.mjs';

const DEFAULT_URL = process.env.CLAUDEVILLE_URL || null;
const DEFAULT_SWITCH_COUNT = Number(process.env.CLAUDEVILLE_LIFECYCLE_SWITCHES) || 250;
const DEFAULT_TIMEOUT_MS = Number(process.env.CLAUDEVILLE_BROWSER_TIMEOUT_MS) || 30_000;
const OWNER_KEYS = [
  'world',
  'dataSource',
  'wsClient',
  'agentManager',
  'modeManager',
  'sessionWatcher',
  'notificationService',
  'topBar',
  'sidebar',
  'toast',
  'modal',
  'renderer',
  'dashboardRenderer',
  'activityPanel',
  'assets',
  'chronicleStore',
  'auroraGate',
  'biographyService',
  'moodService',
  'affinityService',
];
const STATIC_OWNER_TARGETS = new Set([
  '#activityPanel',
  '#agentList',
  '#btnModeCharacter',
  '#btnModeDashboard',
  '#modalClose',
  '#modalOverlay',
  '#panelClose',
  '#sidebarToggle',
  '#topbarCinemaToggle',
  '#topbarSoundMenu',
  '#topbarSoundToggle',
  '#worldCanvas',
  'input.sidebar__filter-input',
  'span.topbar__version',
]);
const PERSISTENT_EVENT_BUS_LISTENERS = {
  'agent:deselected': 1,
  'agent:selected': 1,
  // application/TabWriteLease.js: one module-level listener that runs the
  // queued lease work after each update batch.
  'batch:end': 1,
};

function usage() {
  console.log(`Usage: node scripts/smoke/browser-lifecycle.mjs [options]

Options:
  --url=<url>       ClaudeVille URL (default: an isolated server from this checkout)
  --count=<number>  Mode switches to run (default: ${DEFAULT_SWITCH_COUNT})
  --timeout=<ms>    Browser operation timeout (default: ${DEFAULT_TIMEOUT_MS})
  --loss-reason=<unknown|destroyed>
                    First run a WebGPU device-loss probe (needs a hardware
                    adapter): 'unknown' resolves device.lost as a transient
                    loss and expects a rebuilt WebGPU world; 'destroyed' calls
                    device.destroy() and expects the WebGL2 world (default: no probe)
  --headed          Show the Chromium window
  --help            Print this help

Environment equivalents: CLAUDEVILLE_URL, CLAUDEVILLE_LIFECYCLE_SWITCHES,
CLAUDEVILLE_BROWSER_TIMEOUT_MS.`);
}

function parseArgs(argv) {
  const options = {
    url: DEFAULT_URL,
    count: DEFAULT_SWITCH_COUNT,
    timeoutMs: DEFAULT_TIMEOUT_MS,
    lossReason: null,
    headed: false,
  };
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    if (arg === '--help') {
      usage();
      process.exit(0);
    }
    if (arg === '--headed') {
      options.headed = true;
      continue;
    }
    const [flag, inlineValue] = arg.split('=', 2);
    if (!['--url', '--count', '--timeout', '--loss-reason'].includes(flag)) {
      throw new Error(`Unknown argument: ${arg}`);
    }
    const value = inlineValue ?? argv[++index];
    if (!value) throw new Error(`Missing value for ${flag}`);
    if (flag === '--url') options.url = value;
    if (flag === '--count') options.count = Number(value);
    if (flag === '--timeout') options.timeoutMs = Number(value);
    if (flag === '--loss-reason') options.lossReason = value;
  }
  if (options.lossReason !== null && !['unknown', 'destroyed'].includes(options.lossReason)) {
    throw new Error(`--loss-reason must be unknown or destroyed, received ${options.lossReason}`);
  }
  if (!Number.isInteger(options.count) || options.count < 1) {
    throw new Error(`--count must be a positive integer, received ${options.count}`);
  }
  if (!Number.isFinite(options.timeoutMs) || options.timeoutMs < 1000) {
    throw new Error(`--timeout must be at least 1000ms, received ${options.timeoutMs}`);
  }
  return options;
}

function listenerCounts(entries) {
  const counts = {};
  for (const entry of entries) {
    const key = `${entry.target}:${entry.type}`;
    counts[key] = (counts[key] || 0) + 1;
  }
  return counts;
}

function ownerDomListeners(entries) {
  return entries.filter((entry) => {
    if (STATIC_OWNER_TARGETS.has(entry.target)) return true;
    if (entry.target === 'window') {
      if (entry.type === 'load' || entry.type.startsWith('__playwright_')) return false;
      return entry.capture === false;
    }
    if (entry.target === 'document') {
      return ['visibilitychange', 'pointerdown', 'keydown'].includes(entry.type);
    }
    return ['BroadcastChannel', 'MediaQueryList'].includes(entry.target);
  });
}

async function installListenerAudit(page) {
  await page.addInitScript(() => {
    const originalAdd = EventTarget.prototype.addEventListener;
    const originalRemove = EventTarget.prototype.removeEventListener;
    const targetIds = new WeakMap();
    const listenerIds = new WeakMap();
    const active = new Map();
    let nextTargetId = 1;
    let nextListenerId = 1;

    const idFor = (map, value, next) => {
      if (!map.has(value)) map.set(value, next());
      return map.get(value);
    };
    const captureFor = (options) => (
      typeof options === 'boolean' ? options : Boolean(options?.capture)
    );
    const keyFor = (target, type, listener, options) => {
      const targetId = idFor(targetIds, target, () => nextTargetId++);
      const listenerId = idFor(listenerIds, listener, () => nextListenerId++);
      return `${targetId}|${type}|${listenerId}|${captureFor(options) ? 1 : 0}`;
    };
    const labelFor = (target) => {
      if (target === window) return 'window';
      if (target === document) return 'document';
      if (target instanceof Element) {
        if (target.id) return `#${target.id}`;
        const classes = [...target.classList].slice(0, 2).join('.');
        return `${target.tagName.toLowerCase()}${classes ? `.${classes}` : ''}`;
      }
      return target?.constructor?.name || 'EventTarget';
    };

    EventTarget.prototype.addEventListener = function addEventListener(type, listener, options) {
      if (!listener || (typeof listener !== 'function' && typeof listener !== 'object')) {
        return originalAdd.call(this, type, listener, options);
      }
      const key = keyFor(this, type, listener, options);
      if (active.has(key)) return;
      const optsObj = typeof options === 'object' && options !== null ? options : null;
      const signal = optsObj?.signal;
      if (signal?.aborted) {
        return originalAdd.call(this, type, listener, options);
      }
      let wrapped = listener;
      if (optsObj?.once) {
        if (typeof listener === 'function') {
          wrapped = function onceWrapper(...args) {
            active.delete(key);
            return listener.apply(this, args);
          };
        } else {
          wrapped = {
            handleEvent(event) {
              active.delete(key);
              return listener.handleEvent(event);
            },
          };
        }
      }
      originalAdd.call(this, type, wrapped, options);
      const entry = {
        targetRef: new WeakRef(this),
        type: String(type),
        capture: captureFor(options),
        wrapped,
      };
      active.set(key, entry);
      if (signal && typeof signal.addEventListener === 'function') {
        originalAdd.call(signal, 'abort', () => {
          if (active.get(key) === entry) active.delete(key);
        }, { once: true });
      }
    };
    EventTarget.prototype.removeEventListener = function removeEventListener(type, listener, options) {
      if (!listener || (typeof listener !== 'function' && typeof listener !== 'object')) {
        return originalRemove.call(this, type, listener, options);
      }
      const key = keyFor(this, type, listener, options);
      const existing = active.get(key);
      originalRemove.call(this, type, existing?.wrapped || listener, options);
      active.delete(key);
    };

    window.__cvLifecycleListenerAudit = {
      snapshot() {
        const out = [];
        for (const [key, entry] of active.entries()) {
          const target = entry.targetRef.deref();
          if (!target) {
            active.delete(key);
            continue;
          }
          out.push({
            target: labelFor(target),
            type: entry.type,
            capture: entry.capture,
          });
        }
        return out.sort((a, b) => (
          a.target.localeCompare(b.target)
          || a.type.localeCompare(b.type)
          || Number(a.capture) - Number(b.capture)
        ));
      },
    };
  });
}

async function runtimeSnapshot(page) {
  return page.evaluate(async (ownerKeys) => {
    const { eventBus } = await import('/src/domain/events/DomainEvent.js');
    const app = window.__claudeVilleApp || window.__cvLifecycleRefs?.app || null;
    const perf = window.__claudeVillePerf || {};
    const canvasBudget = typeof perf.canvasBudget === 'function' ? perf.canvasBudget() : null;
    return {
      bootState: app?._bootState || null,
      destroyed: Boolean(app?._destroyed),
      mode: app?.modeManager?.getCurrentMode?.() || null,
      owners: Object.fromEntries(ownerKeys.map((key) => [key, app?.[key] != null])),
      eventBus: Object.fromEntries(
        [...eventBus.listeners.entries()]
          .map(([name, callbacks]) => [name, callbacks.size])
          .sort(([a], [b]) => a.localeCompare(b)),
      ),
      domListeners: window.__cvLifecycleListenerAudit?.snapshot?.() || [],
      cards: {
        map: app?.dashboardRenderer?.cards?.size || 0,
        dom: document.querySelectorAll('.dash-card').length,
        sections: document.querySelectorAll('.dashboard__section').length,
        avatarCanvases: document.querySelectorAll('.dash-card canvas, .activity-panel canvas').length,
      },
      canvas: {
        width: document.getElementById('worldCanvas')?.width || 0,
        height: document.getElementById('worldCanvas')?.height || 0,
      },
      ui: {
        characterDisplay: document.getElementById('characterMode')?.style.display ?? null,
        dashboardDisplay: document.getElementById('dashboardMode')?.style.display ?? null,
        characterActive: document.getElementById('btnModeCharacter')?.classList.contains('topbar__mode-btn--active') || false,
        dashboardActive: document.getElementById('btnModeDashboard')?.classList.contains('topbar__mode-btn--active') || false,
        selectionEcho: document.body.hasAttribute('data-cv-selected'),
      },
      panel: {
        open: document.body.classList.contains('cv-panel-open'),
        display: document.getElementById('activityPanel')?.style.display ?? null,
      },
      perf: {
        keys: Object.keys(perf).sort(),
        hasCanvasBudget: typeof perf.canvasBudget === 'function',
        canvasBudget,
      },
      sessionDetails: window.__claudeVilleSessionDetails?.snapshot?.() || null,
      globals: {
        app: Boolean(window.__claudeVilleApp),
        chronicle: Boolean(window.__chronicle),
        cameraSet: typeof window.cameraSet === 'function',
      },
    };
  }, OWNER_KEYS);
}

async function runSessionWatcherProbe(page) {
  return page.evaluate(async () => {
    const [{ SessionWatcher }, { eventBus }] = await Promise.all([
      import('/src/application/SessionWatcher.js'),
      import('/src/domain/events/DomainEvent.js'),
    ]);
    const before = Object.fromEntries(
      [...eventBus.listeners.entries()].map(([name, callbacks]) => [name, callbacks.size]),
    );
    const deferred = [];
    const signals = [];
    const makeDeferred = (signal) => new Promise((resolve) => {
      signals.push(signal);
      deferred.push(resolve);
    });
    const agentManager = {
      messages: [],
      handleWebSocketMessage(message) { this.messages.push(message); },
    };
    const wsClient = {
      isConnected: false,
      connectCalls: 0,
      disconnectCalls: 0,
      connect() { this.connectCalls++; },
      disconnect() { this.disconnectCalls++; },
    };
    const dataSource = {
      getSessions({ signal } = {}) { return makeDeferred(signal); },
      getUsage({ signal } = {}) { return makeDeferred(signal); },
    };
    let usageEvents = 0;
    const onUsage = () => { usageEvents++; };
    eventBus.on('usage:updated', onUsage);

    const watcher = new SessionWatcher(agentManager, wsClient, dataSource);
    watcher.start();
    const firstPoll = watcher._pollPromise;
    const singleFlight = watcher._poll() === firstPoll;
    await Promise.resolve();
    watcher.stop();
    const abortedOnStop = signals.length === 2 && signals.every((signal) => signal?.aborted);
    deferred[0]?.([{ id: 'late-session' }]);
    deferred[1]?.({ totalInput: 1 });
    await firstPoll;
    eventBus.off('usage:updated', onUsage);

    const after = Object.fromEntries(
      [...eventBus.listeners.entries()].map(([name, callbacks]) => [name, callbacks.size]),
    );
    return {
      singleFlight,
      abortedOnStop,
      running: watcher.running,
      pollTimerCleared: watcher.pollTimer === null,
      pollControllerCleared: watcher._pollController === null,
      pollPromiseCleared: watcher._pollPromise === null,
      managerMessages: agentManager.messages.length,
      usageEvents,
      connectCalls: wsClient.connectCalls,
      disconnectCalls: wsClient.disconnectCalls,
      listenerCountsRestored: JSON.stringify(before) === JSON.stringify(after),
    };
  });
}

async function runSessionDetailsAbortProbe(page) {
  return page.evaluate(async () => {
    const { sessionDetailsService } = await import('/src/presentation/shared/SessionDetailsService.js');
    const originalFetch = window.fetch;
    const deferred = [];
    const makeResponse = detail => ({ ok: true, json: async () => detail });
    try {
      sessionDetailsService.clear();
      window.fetch = (input, init = {}) => new Promise(resolve => {
        deferred.push({ input: String(input), init, resolve });
      });

      const clearAgent = {
        id: '__delayed_detail__',
        provider: 'claude',
        projectPath: '/lifecycle/detail',
      };
      const pending = sessionDetailsService.fetchSessionDetail(clearAgent);
      await Promise.resolve();
      const before = sessionDetailsService.getDebugSnapshot();
      sessionDetailsService.clear();
      deferred.shift().resolve(makeResponse({ sessionId: clearAgent.id, marker: 'late-clear' }));
      await pending;
      await Promise.resolve();
      const afterClear = sessionDetailsService.getDebugSnapshot();

      const singleAgent = {
        id: '__deleted_single__',
        provider: 'claude',
        projectPath: '/lifecycle/single',
      };
      const oldSingle = sessionDetailsService.fetchSessionDetail(singleAgent);
      await Promise.resolve();
      const oldRequest = deferred.shift();
      sessionDetailsService.deleteForAgent(singleAgent);
      const newSingle = sessionDetailsService.fetchSessionDetail(singleAgent);
      await Promise.resolve();
      const newRequest = deferred.shift();
      newRequest.resolve(makeResponse({ sessionId: singleAgent.id, marker: 'new' }));
      await newSingle;
      oldRequest.resolve(makeResponse({ sessionId: singleAgent.id, marker: 'old' }));
      await oldSingle;
      await Promise.resolve();
      const singleState = sessionDetailsService.detailCacheState(singleAgent);

      sessionDetailsService.clear();
      const batchAgents = [
        { id: '__deleted_batch__', provider: 'claude', projectPath: '/lifecycle/batch' },
        { id: '__kept_batch__', provider: 'claude', projectPath: '/lifecycle/batch' },
      ];
      const batch = sessionDetailsService.fetchSessionDetailsBatch(batchAgents);
      await Promise.resolve();
      const batchRequest = deferred.shift();
      sessionDetailsService.deleteForAgent(batchAgents[0]);
      const keys = Object.fromEntries(batchAgents.map(agent => [
        sessionDetailsService.getSessionDetailKey(agent),
        { sessionId: agent.id, marker: agent.id },
      ]));
      batchRequest.resolve(makeResponse({ details: keys }));
      await batch;
      await Promise.resolve();

      return {
        before,
        afterClear,
        single: {
          oldAborted: Boolean(oldRequest.init.signal?.aborted),
          marker: singleState?.value?.marker || null,
          cacheEntries: sessionDetailsService.getDebugSnapshot().cacheEntries,
        },
        batch: {
          requestAborted: Boolean(batchRequest.init.signal?.aborted),
          deletedCached: sessionDetailsService.detailCacheState(batchAgents[0])?.hasEntry || false,
          keptCached: sessionDetailsService.detailCacheState(batchAgents[1])?.hasEntry || false,
          cacheEntries: sessionDetailsService.getDebugSnapshot().cacheEntries,
        },
      };
    } finally {
      window.fetch = originalFetch;
      sessionDetailsService.clear();
    }
  });
}

// The boot-idle build (0.1) must deliver the audio route; a missing helper is
// a failure, never a silent `{ available: false }`.
const AUDIO_ROUTE_TIMEOUT_MS = 8000;

async function waitForAudioRoute(page) {
  await page.waitForFunction(() => typeof window.__claudevilleAudio === 'function', null, {
    timeout: AUDIO_ROUTE_TIMEOUT_MS,
  });
  return page.evaluate(() => window.__claudevilleAudio());
}

async function waitForAudio(page, predicate, arg = null, timeout = 5000) {
  await page.waitForFunction(predicate, arg, { timeout });
  return page.evaluate(() => window.__claudevilleAudio());
}

// The real enable (7.1): a click on the sound note; a profile's first-ever
// click opens the SOUND panel's presets, so the Town band is picked there.
async function enableTownBandFromChip(page) {
  await page.click('#topbarSoundToggle');
  const panelOpen = await page.evaluate(() => {
    const panel = document.getElementById('soundPanel');
    return Boolean(panel && !panel.hidden && panel.getBoundingClientRect().width > 0);
  });
  if (panelOpen) {
    await page.click('#soundPresets [role="radio"][data-preset="townBand"]');
    await page.keyboard.press('Escape');
  }
}

// Fresh profile, no interaction: the route exists from boot idle with no
// AudioContext, and a council gathering is played (captioned) exactly once.
// A live or simulated village has its own cue traffic, and the governor
// rightly refuses a council inside its cooldown, spacing, budget or urgent
// guard; the probe waits for a window in which the governor would admit one,
// so any council cue after the emit is the probe's own.
async function runBootAudioRouteProbe(page) {
  const route = await waitForAudioRoute(page);
  const caption = await page.evaluate(async () => {
    const { eventBus } = await import('/src/domain/events/DomainEvent.js');
    const governor = window.__claudeVilleApp?.topBar?.audio?.directors?.signals?.governor;
    const admits = () => {
      if (!governor) return true;
      const now = Date.now();
      const recent = (governor._recent || []).filter(t => now - t < 60_000);
      return now - (governor._lastByKind?.get('council') || 0) >= 60_000
        && recent.length < governor.maxPerMinute
        && (recent.length === 0 || now - recent[recent.length - 1] >= governor.minSpacingMs)
        && now >= governor._urgentUntil
        && !governor._routine?.length;
    };
    const quietDeadline = performance.now() + 75_000;
    while (!admits() && performance.now() < quietDeadline) {
      await new Promise(resolve => setTimeout(resolve, 100));
    }

    const played = [];
    const record = (payload) => { if (payload?.kind === 'council') played.push(payload); };
    const container = document.getElementById('toastContainer');
    let captioned = false;
    const observer = new MutationObserver((records) => {
      for (const entry of records) {
        for (const node of entry.addedNodes) {
          if ((node.textContent || '').includes('lifecycle-probe gathered')) captioned = true;
        }
      }
    });
    if (container) observer.observe(container, { childList: true, subtree: true });
    eventBus.on('audio:cue-played', record);
    // Sound is off on a fresh profile, so the default caption setting shows
    // signals only (plan 3.8); ask for event captions for this probe.
    const previousCaptions = localStorage.getItem('claudeville.captions');
    localStorage.setItem('claudeville.captions', 'events');
    const startedAt = performance.now();
    try {
      eventBus.emit('team:gather', { teamName: 'lifecycle-probe', teamSize: 3 });
      while (performance.now() - startedAt < 1000) {
        if (captioned && played.length > 0) break;
        await new Promise(resolve => setTimeout(resolve, 25));
      }
      return { cuesPlayed: played.length, captioned };
    } finally {
      observer.disconnect();
      eventBus.off('audio:cue-played', record);
      if (previousCaptions === null) localStorage.removeItem('claudeville.captions');
      else localStorage.setItem('claudeville.captions', previousCaptions);
    }
  });
  return {
    available: route.available,
    enabled: route.enabled,
    contextState: route.contextState,
    soundState: route.soundState,
    ...caption,
  };
}

// A returning user (sound stored on) with no gesture yet: the chip is armed
// with no context, and the first click on it starts the Town band instead of
// turning sound off; a second click on the playing chip turns it off.
//
// It runs in its own browser context because Playwright evaluates scripts
// with a synthetic user gesture, which sets Chrome's sticky activation — and
// a controller built after any activation rightly starts on its own (0.1),
// so the armed state would never be observable. The init script reports
// `navigator.userActivation` from trusted input only, as for a real visitor.
//
// The one-second budget runs in the page, from the trusted gesture to the
// moment the chip says `playing`, so Playwright's actionability checks
// before it dispatches the click are not charged to the start. A
// MutationObserver stamps the chip's change in the task that makes it; a
// polled predicate would wait for the next animation frame, which a
// headless software compositor stretches to hundreds of milliseconds. The
// probe runs before the main page opens for the same reason: a second live
// World page shares the headless GPU process and lengthens every frame the
// start waits on (the worklet and the context's state change each resolve
// in a task of their own).
async function runArmedChipProbe(browser, url, timeoutMs) {
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  try {
    await context.addInitScript(() => {
      window.localStorage.setItem('claudeville.sound.enabled', 'true');
      let active = false;
      const mark = (event) => {
        if (!event.isTrusted) return;
        if (!active) window.__armedGestureAt = performance.now();
        active = true;
      };
      window.addEventListener('pointerdown', mark, true);
      window.addEventListener('keydown', mark, true);
      document.addEventListener('DOMContentLoaded', () => {
        const chip = document.getElementById('topbarSoundToggle');
        if (!chip) return;
        new MutationObserver(() => {
          if (window.__armedGestureAt === undefined || window.__armedRunningAt !== undefined) return;
          if (chip.getAttribute('data-sound-state') === 'playing') window.__armedRunningAt = performance.now();
        }).observe(chip, { attributes: true, attributeFilter: ['data-sound-state'] });
      }, { once: true });
      Object.defineProperty(Navigator.prototype, 'userActivation', {
        configurable: true,
        get: () => ({ hasBeenActive: active, isActive: active }),
      });
    });
    const page = await context.newPage();
    page.setDefaultTimeout(timeoutMs);
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: timeoutMs });
    await page.waitForFunction(() => {
      const state = window.__claudeVilleApp?._bootState;
      return state === 'ready' || state === 'failed';
    });
    const armed = await waitForAudioRoute(page);
    const chipState = await page.getAttribute('#topbarSoundToggle', 'data-sound-state');

    await page.click('#topbarSoundToggle');
    const started = await waitForAudio(page, () => {
      const audio = window.__claudevilleAudio?.();
      return audio?.contextState === 'running' && audio?.running === true;
    });
    const startMs = await page.evaluate(() => window.__armedRunningAt - window.__armedGestureAt);

    await page.click('#topbarSoundToggle');
    const stopped = await waitForAudio(page, () => window.__claudevilleAudio?.()?.enabled === false);
    return {
      bootState: await page.evaluate(() => window.__claudeVilleApp?._bootState),
      armed: {
        enabled: armed.enabled,
        contextState: armed.contextState,
        soundState: armed.soundState,
        chipState,
      },
      firstClick: {
        enabled: started.enabled,
        contextState: started.contextState,
        soundState: started.soundState,
        withinOneSecond: startMs <= 1000,
      },
      secondClickDisabled: stopped.enabled === false,
      startMs: Math.round(startMs),
    };
  } finally {
    await context.close();
  }
}

// The real TopBar enable path through blur, the background setting, a hidden
// tab, a hidden-tab summons, and return.
async function runActualAudioLifecycleProbe(page) {
  const initial = await waitForAudioRoute(page);
  if (!initial.available) throw new Error('AudioContext unavailable in the smoke browser');
  if (!initial.enabled) await enableTownBandFromChip(page);
  const running = await waitForAudio(page, () => {
    const audio = window.__claudevilleAudio?.();
    return audio?.contextState === 'running' && audio?.running === true;
  });

  // Blur with the default background keeps the full mix (past the 800 ms
  // suspend delay a signals-only blur would use).
  await page.evaluate(() => window.dispatchEvent(new Event('blur')));
  await page.waitForTimeout(1200);
  const blurred = await page.evaluate(() => window.__claudevilleAudio());
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  const focused = await waitForAudio(page, () => {
    const audio = window.__claudevilleAudio?.();
    return audio?.blurred === false && audio?.contextState === 'running' && audio?.running === true;
  });

  // "Signals only" makes a blur behave like a hidden tab: the band pauses
  // in place and focus resumes it.
  await page.evaluate(() => {
    window.localStorage.setItem('claudeville.sound.background', 'signals');
    window.dispatchEvent(new Event('blur'));
  });
  const signalsBlur = await waitForAudio(page, () => window.__claudevilleAudio?.()?.contextState === 'suspended');
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  const signalsFocus = await waitForAudio(page, () => {
    const audio = window.__claudevilleAudio?.();
    return audio?.contextState === 'running' && audio?.running === true;
  });
  await page.evaluate(() => window.__claudevilleAudio().setBackground('play'));

  await page.evaluate(() => {
    window.__cvOriginalHiddenDescriptor = Object.getOwnPropertyDescriptor(document, 'hidden') || null;
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => true });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  const hidden = await waitForAudio(page, () => window.__claudevilleAudio?.()?.contextState === 'suspended');

  // A summons while hidden wakes the context for the bell, then suspends.
  const wake = await page.evaluate(async () => {
    const { eventBus } = await import('/src/domain/events/DomainEvent.js');
    const context = window.__claudeVilleApp?.topBar?.audio?.engine?.context;
    const states = [];
    const onState = () => states.push(context.state);
    context?.addEventListener('statechange', onState);
    const cues = [];
    const onCue = (payload) => cues.push(payload?.kind);
    eventBus.on('audio:cue-played', onCue);
    const before = window.__claudevilleAudio().wakeCount;
    const agentId = `__lifecycle_hidden_summons_${Date.now()}__`;
    try {
      eventBus.emit('attention:raised', {
        agentId,
        agent: { id: agentId, name: 'Lifecycle Probe', status: 'waiting_on_user' },
        status: 'waiting_on_user',
        reason: 'lifecycle probe',
        waitingCount: 1,
        oldestWaitMs: 0,
      });
      const startedAt = performance.now();
      let resuspended = false;
      while (performance.now() - startedAt < 10_000) {
        await new Promise(resolve => setTimeout(resolve, 50));
        const audio = window.__claudevilleAudio();
        resuspended = audio.wakeCount > before && audio.contextState === 'suspended' && states.includes('running');
        if (resuspended) break;
      }
      return {
        woke: window.__claudevilleAudio().wakeCount === before + 1,
        ranDuringWake: states.includes('running'),
        resuspended,
        summonsPlayed: cues.includes('summons'),
      };
    } finally {
      context?.removeEventListener('statechange', onState);
      eventBus.off('audio:cue-played', onCue);
    }
  });

  await page.evaluate(() => {
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => false });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  const visible = await waitForAudio(page, () => {
    const audio = window.__claudevilleAudio?.();
    return audio?.contextState === 'running' && audio?.running === true;
  });
  await page.evaluate(() => {
    if (window.__cvOriginalHiddenDescriptor) {
      Object.defineProperty(document, 'hidden', window.__cvOriginalHiddenDescriptor);
    } else {
      delete document.hidden;
    }
    delete window.__cvOriginalHiddenDescriptor;
  });
  if (!initial.enabled) {
    await page.click('#topbarSoundToggle');
    await waitForAudio(page, () => window.__claudevilleAudio?.()?.enabled === false);
  }

  return {
    available: true,
    runningState: running.contextState,
    runningSoundState: running.soundState,
    blurState: blurred.contextState,
    blurRunning: blurred.running,
    focusState: focused.contextState,
    signalsBlurState: signalsBlur.contextState,
    signalsFocusRunning: signalsFocus.running,
    hiddenState: hidden.contextState,
    hiddenRunning: hidden.running,
    hiddenPaused: hidden.paused,
    hiddenSoundState: hidden.soundState,
    wake,
    visibleState: visible.contextState,
    visibleRunning: visible.running,
    visiblePaused: visible.paused,
  };
}

// Races the real browser cannot schedule on demand: a stubbed engine behind a
// throwaway controller, driven through the public enable path.
async function runAudioLifecycleProbe(page) {
  return page.evaluate(async () => {
    const { AmbientAudioController } = await import('/src/presentation/shared/AmbientAudioController.js');
    const previousDebug = window.__claudevilleAudio;
    const hiddenDescriptor = Object.getOwnPropertyDescriptor(document, 'hidden');
    let hidden = false;
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden });
    const storedEnabled = window.localStorage.getItem('claudeville.sound.enabled');
    const storedMode = window.localStorage.getItem('claudeville.sound.mode');

    const calls = { ensure: 0, start: 0, stop: 0, suspend: 0, dispose: 0, directorStart: 0, pause: 0, resume: 0 };
    let delayedResolve = null;
    let delayEnsure = false;
    const controller = new AmbientAudioController();
    // Retire the real graph owners the constructor built before stubbing.
    controller.directors.signals.destroy();
    controller.directors.bgm.destroy();
    await controller.engine.dispose();
    controller.available = true;
    controller.engine = {
      context: { state: 'running' },
      now() { return 0; },
      setVolumeStep() {},
      fadeDirector() { return 0; },
      setGroupLevel() {},
      setBedCompensation() {},
      ensureContext() {
        calls.ensure++;
        if (!delayEnsure) return Promise.resolve(true);
        return new Promise(resolve => { delayedResolve = resolve; });
      },
      start() { calls.start++; },
      stop() { calls.stop++; },
      suspend() { calls.suspend++; return Promise.resolve(); },
      dispose() { calls.dispose++; return Promise.resolve(); },
      rms() { return 0; },
    };
    const director = {
      running: false,
      paused: false,
      start() {
        if (this.running) return;
        this.running = true;
        calls.directorStart++;
      },
      stop() { this.running = false; this.paused = false; },
      pause() { this.paused = true; calls.pause++; return 0; },
      resume() { this.paused = false; calls.resume++; },
      currentPhase() { return 'day'; },
      setHidden() {},
      setSignalRouting() {},
      setCuesEnabled() {},
      playReminder() { return false; },
      snapshot() { return {}; },
      cue() {},
    };
    // The stub plays the Town band; the signals route rides along idle.
    controller.directors = { signals: { ...director }, bgm: director };
    // The awakening (7.4) plays on the real kit, which the stub engine has
    // no graph for; these races are about starts and pauses, not its voice.
    controller.cues.kit.playAwaken = () => false;

    try {
      controller.setPreset('townBand', { fromUser: true });
      await Promise.resolve();
      await Promise.resolve();
      const startedOnce = calls.start === 1 && calls.directorStart === 1;

      window.dispatchEvent(new Event('blur'));
      await new Promise(resolve => setTimeout(resolve, 850));
      const blurKeptPlaying = calls.suspend === 0 && calls.stop === 0 && director.running === true;
      window.dispatchEvent(new Event('focus'));

      // Hidden pauses in place: the director keeps its instance and the
      // context suspends once the groups have closed.
      hidden = true;
      document.dispatchEvent(new Event('visibilitychange'));
      await new Promise(resolve => setTimeout(resolve, 850));
      const suspendedWhileHidden = calls.suspend === 1 && calls.pause === 1
        && director.running === true && director.paused === true;

      hidden = false;
      document.dispatchEvent(new Event('visibilitychange'));
      await Promise.resolve();
      await Promise.resolve();
      const resumedInPlace = calls.start === 2 && calls.resume === 1 && calls.directorStart === 1;

      // An absence past ten minutes rebuilds instead of resuming.
      hidden = true;
      document.dispatchEvent(new Event('visibilitychange'));
      controller._paused.at -= 11 * 60 * 1000;
      hidden = false;
      document.dispatchEvent(new Event('visibilitychange'));
      await Promise.resolve();
      await Promise.resolve();
      const rebuiltAfterLongAbsence = calls.start === 3 && calls.resume === 1
        && calls.directorStart === 2 && director.paused === false;

      delayEnsure = true;
      const pendingActivation = controller._activate();
      await Promise.resolve();
      const destroy = controller.destroy();
      delayedResolve(true);
      await Promise.all([pendingActivation, destroy]);
      return {
        startedOnce,
        blurKeptPlaying,
        suspendedWhileHidden,
        resumedInPlace,
        rebuiltAfterLongAbsence,
        noStartAfterDestroy: calls.start === 3 && calls.directorStart === 2,
        disposedOnce: calls.dispose === 1,
      };
    } finally {
      await controller.destroy();
      if (hiddenDescriptor) Object.defineProperty(document, 'hidden', hiddenDescriptor);
      else delete document.hidden;
      if (previousDebug) window.__claudevilleAudio = previousDebug;
      else delete window.__claudevilleAudio;
      // The throwaway controller persisted its enable and preset; the app's stay.
      if (storedEnabled === null) window.localStorage.removeItem('claudeville.sound.enabled');
      else window.localStorage.setItem('claudeville.sound.enabled', storedEnabled);
      if (storedMode === null) window.localStorage.removeItem('claudeville.sound.mode');
      else window.localStorage.setItem('claudeville.sound.mode', storedMode);
    }
  });
}

async function runFrameFailureProbe(page) {
  return page.evaluate(async () => {
    const { eventBus } = await import('/src/domain/events/DomainEvent.js');
    const renderer = window.__claudeVilleApp?.renderer;
    if (!renderer) throw new Error('frame failure probe requires the World renderer');

    const original = {
      update: renderer._update,
      render: renderer._render,
      reset: renderer._resetContextAfterFrameFailure,
      stats: renderer._frameFailureStats,
      running: renderer.running,
      worldModeActive: renderer._worldModeActive,
      contextLost: renderer._contextLost,
      requestAnimationFrame: window.requestAnimationFrame,
      consoleError: console.error,
    };
    const events = [];
    const onError = detail => events.push({ ...detail });
    eventBus.on('world:frame-error', onError);
    let scheduled = 0;
    let contextResets = 0;
    let updateCalls = 0;
    let renderCalls = 0;
    // Ticks one ambient-only interval apart, plus a margin: each clears the
    // 60 fps cap (FP-1a) and the 30 fps cap an empty village's ambient-only
    // frames get (FP-1b).
    const { AMBIENT_FRAME_PACING_INTERVAL_MS } = await import('/src/presentation/character-mode/FramePacing.js');
    const tickStepMs = Math.ceil(AMBIENT_FRAME_PACING_INTERVAL_MS) + 4;
    let frameAt = performance.now();

    try {
      renderer._stopLoop();
      renderer.running = true;
      renderer._worldModeActive = true;
      renderer._contextLost = false;
      renderer._frameFailureStats = {
        total: 0,
        consecutive: 0,
        lastStage: null,
        lastMessage: null,
        lastAt: 0,
        lastReportedAt: -Infinity,
        byStage: {},
        paused: false,
      };
      window.requestAnimationFrame = () => {
        scheduled++;
        return 4242;
      };
      console.error = () => {};
      renderer._resetContextAfterFrameFailure = () => { contextResets++; };

      renderer._update = () => { updateCalls++; throw new Error('injected update failure'); };
      renderer._render = () => { renderCalls++; };
      renderer._loop(frameAt += tickStepMs);
      renderer._loop(frameAt += tickStepMs);
      renderer._loop(frameAt += tickStepMs);
      const updateTrip = {
        paused: renderer._frameFailureStats.paused,
        scheduled,
        lastEvent: events.at(-1) || null,
      };
      const updateRecovered = renderer.resumeAfterFrameFailure();

      renderer.frameId = null;
      renderer._frameFailureStats.lastReportedAt = -Infinity;
      renderer._update = () => { updateCalls++; };
      renderer._render = () => { renderCalls++; throw new Error('injected render failure'); };
      const scheduledBeforeRender = scheduled;
      renderer._loop(frameAt += tickStepMs);
      renderer._loop(frameAt += tickStepMs);
      renderer._loop(frameAt += tickStepMs);
      const renderTrip = {
        paused: renderer._frameFailureStats.paused,
        scheduled: scheduled - scheduledBeforeRender,
        lastEvent: events.at(-1) || null,
      };
      const renderRecovered = renderer.resumeAfterFrameFailure();

      return {
        updateTrip,
        renderTrip,
        updateRecovered,
        renderRecovered,
        updateCalls,
        renderCalls,
        contextResets,
      };
    } finally {
      eventBus.off('world:frame-error', onError);
      renderer._stopLoop();
      renderer._update = original.update;
      renderer._render = original.render;
      renderer._resetContextAfterFrameFailure = original.reset;
      renderer._frameFailureStats = original.stats;
      renderer.running = original.running;
      renderer._worldModeActive = original.worldModeActive;
      renderer._contextLost = original.contextLost;
      window.requestAnimationFrame = original.requestAnimationFrame;
      console.error = original.consoleError;
      renderer.frameId = null;
      if (renderer.running && renderer._worldModeActive && !renderer._contextLost) renderer._startLoop();
    }
  });
}

async function runContextRecoveryProbe(page) {
  const lost = await page.evaluate(async () => {
    const app = window.__claudeVilleApp;
    const renderer = app?.renderer;
    const canvas = document.getElementById('worldCanvas');
    if (!renderer || !canvas) throw new Error('context recovery probe requires the World canvas');
    const lostEvent = new Event('contextlost', { cancelable: true });
    canvas.dispatchEvent(lostEvent);
    const lost = {
      defaultPrevented: lostEvent.defaultPrevented,
      contextLost: renderer._contextLost,
      frameStopped: renderer.frameId === null,
      volatilePixels: renderer.getCanvasBudget().volatilePixels,
    };
    canvas.dispatchEvent(new Event('contextrestored'));
    // A restore rebuilds every World resource (the Dashboard-trip resume).
    await renderer._worldResumePromise;
    return lost;
  });
  // The paced loop may skip callbacks while terrain is rehydrating.
  const restored = await page.waitForFunction(() => {
    const renderer = window.__claudeVilleApp?.renderer;
    if (!renderer || renderer._contextLost || !renderer.ctx || renderer.frameId === null) return false;
    const volatilePixels = renderer.getCanvasBudget().volatilePixels;
    return volatilePixels > 0 && { contextLost: false, contextReady: true, framePending: true, volatilePixels };
  });
  return { lost, restored: await restored.jsonValue() };
}

async function primeInteractiveState(page) {
  await page.evaluate(async () => {
    const app = window.__claudeVilleApp;
    document.getElementById('btnModeDashboard')?.click();
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    const firstAgent = app?.world?.agents?.values?.().next?.().value || null;
    // The panel loads on the first selection; an empty village has none.
    const panel = await app?._loadActivityPanel?.();
    if (firstAgent) panel?.show?.(firstAgent);
    document.getElementById('btnModeCharacter')?.click();
  });
  // Some World listeners (the edge-cue markers) subscribe on the first full
  // frame, which a loaded machine reaches late.
  await page.waitForFunction(() => {
    const renderer = window.__claudeVilleApp?.renderer;
    return renderer?.presentGeneration > 0 && !renderer._firstFrameReason && !renderer._revealSnapshotPending;
  });
  await page.waitForTimeout(100);
}

async function switchModes(page, count) {
  return page.evaluate(async (switchCount) => {
    const app = window.__claudeVilleApp;
    const buttons = {
      character: document.getElementById('btnModeCharacter'),
      dashboard: document.getElementById('btnModeDashboard'),
    };
    const nextFrame = () => new Promise((resolve) => requestAnimationFrame(resolve));
    const settleEvery = Math.min(10, Math.max(2, Math.floor(switchCount / 2)));
    let expected = app.modeManager.getCurrentMode();
    for (let index = 0; index < switchCount; index++) {
      expected = expected === 'character' ? 'dashboard' : 'character';
      buttons[expected].click();
      if (app.modeManager.getCurrentMode() !== expected) {
        throw new Error(`mode switch ${index + 1} did not enter ${expected}`);
      }
      if ((index + 1) % settleEvery === 0) {
        await nextFrame();
      }
    }
    // Always run a settled round-trip across two animation frames so both
    // rapid bursts and full render-settled transitions are exercised even for
    // short runs (`--count=20`).
    for (let round = 0; round < 2; round++) {
      expected = expected === 'character' ? 'dashboard' : 'character';
      buttons[expected].click();
      if (app.modeManager.getCurrentMode() !== expected) {
        throw new Error(`settled mode switch ${round + 1} did not enter ${expected}`);
      }
      await nextFrame();
      await nextFrame();
    }
    return app.modeManager.getCurrentMode();
  }, count);
}

async function prepareDestroyProbe(page) {
  return page.evaluate(async () => {
    const app = window.__claudeVilleApp;
    document.getElementById('btnModeDashboard')?.click();
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));

    const dashboard = app.dashboardRenderer;
    let cards = [...dashboard.cards.values()];
    let syntheticCard = false;
    if (cards.length === 0) {
      const { Agent } = await import('/src/domain/entities/Agent.js');
      const agent = new Agent({
        id: '__browser_lifecycle_probe__',
        name: 'Lifecycle Probe',
        model: 'probe',
        provider: 'claude',
        projectPath: '/lifecycle/probe',
        status: 'idle',
      });
      const card = dashboard._createCard(agent);
      dashboard.cards.set(agent.id, card);
      dashboard.gridEl.appendChild(card);
      dashboard._observer?.observe?.(card);
      cards = [card];
      syntheticCard = true;
    }

    const activity = app.activityPanel;
    const avatars = cards.map((card) => card._avatarCanvas).filter(Boolean);
    if (activity?._heroAvatar) avatars.push(activity._heroAvatar);
    const avatarAudit = { expected: avatars.length, destroyed: 0 };
    for (const avatar of avatars) {
      const originalDestroy = avatar.destroy.bind(avatar);
      avatar.destroy = () => {
        avatarAudit.destroyed++;
        return originalDestroy();
      };
    }
    const { emitAgentSelected } = await import('/src/presentation/shared/AgentSelection.js');
    const selected = app.world?.agents?.values?.().next?.().value || {
      id: cards[0]?.dataset?.agentId || '__browser_lifecycle_probe__',
      name: 'Lifecycle Probe',
    };
    emitAgentSelected(selected);

    const clipboardOwnDescriptor = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
    let resolveClipboard;
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: () => new Promise(resolve => { resolveClipboard = resolve; }),
      },
    });
    const clipboardPromise = dashboard._copyAgentId(cards[0]?.dataset?.agentId || selected.id);
    await Promise.resolve();

    window.__cvLifecycleRefs = {
      app,
      assets: app.assets,
      dashboard,
      activity,
      sidebar: app.sidebar,
      renderer: app.renderer,
      trail: app.renderer?.trailRenderer || null,
      watcher: app.sessionWatcher,
      cards,
      activityNodes: [
        activity?._pinStripEl,
        activity?._journeySectionEl,
        activity?._harborLogSectionEl,
        activity?._chronicleSectionEl,
        activity?._directorFeedSectionEl,
        activity?._relationshipsSectionEl,
        activity?._messageEdgesSectionEl,
      ].filter(Boolean),
      filterWrap: app.sidebar?._filterWrapEl || null,
      clipboard: {
        ownDescriptor: clipboardOwnDescriptor,
        promise: clipboardPromise,
        resolve: resolveClipboard,
      },
      avatarAudit,
    };
    return {
      cards: cards.length,
      avatars: avatars.length,
      syntheticCard,
      selectionSet: document.body.hasAttribute('data-cv-selected'),
    };
  });
}

async function destroyAndInspect(page) {
  return page.evaluate(async (ownerKeys) => {
    const refs = window.__cvLifecycleRefs;
    const app = refs.app;
    const renderer = refs.renderer;
    const lateBiography = {
      identityKeys: [],
      nicknameSets: 0,
      pending: [],
      resolvers: [],
      generationBefore: renderer?._biographyReadGeneration ?? null,
    };
    if (renderer) {
      const syntheticAgent = {
        id: '__browser_lifecycle_late_biography__',
        name: 'Lifecycle Late Biography',
        provider: 'claude',
      };
      const syntheticSprite = {
        agent: syntheticAgent,
        setNickname: () => { lateBiography.nicknameSets++; },
      };
      const originalBiographyService = renderer.biographyService;
      renderer.biographyService = {
        getBiography(identityKey) {
          lateBiography.identityKeys.push(identityKey);
          const pending = new Promise(resolve => { lateBiography.resolvers.push(resolve); });
          lateBiography.pending.push(pending);
          return pending;
        },
      };
      renderer.agentSprites.set(syntheticAgent.id, syntheticSprite);
      renderer._primeNickname(syntheticSprite);
      renderer._chronicleChannelListener?.({
        data: {
          type: 'biography-updated',
          identityKey: 'villager:claude:lifecycle-late-channel',
        },
      });
      renderer.biographyService = originalBiographyService;
    }
    const first = app.destroy();
    const second = app.destroy();
    const identityWhileDestroying = first === second;
    await first;
    const identityAfterDestroy = app.destroy() === first;
    for (const resolve of lateBiography.resolvers) resolve({ nickname: 'the Late Arrival' });
    await Promise.allSettled(lateBiography.pending);
    await Promise.resolve();
    refs.clipboard?.resolve?.();
    await refs.clipboard?.promise;
    if (refs.clipboard?.ownDescriptor) {
      Object.defineProperty(navigator, 'clipboard', refs.clipboard.ownDescriptor);
    } else {
      delete navigator.clipboard;
    }
    const postDestroyBudget = refs.renderer?.getCanvasBudget?.() || null;
    const assetStats = refs.assets?.cacheStats?.() || null;
    return {
      identityWhileDestroying,
      identityAfterDestroy,
      bootState: app._bootState,
      destroyed: app._destroyed,
      ownersCleared: Object.fromEntries(ownerKeys.map((key) => [key, app[key] == null])),
      dashboard: {
        cards: refs.dashboard?.cards?.size ?? null,
        sections: refs.dashboard?._sectionEls?.size ?? null,
        pendingAvatars: refs.dashboard?._pendingAvatarDraws?.size ?? null,
        destroyed: refs.dashboard?._destroyed ?? null,
      },
      activity: {
        destroyed: refs.activity?._destroyed ?? null,
        panelRefCleared: refs.activity?.panelEl == null,
        heroRefCleared: refs.activity?._heroAvatar == null,
        ownedNodesDetached: refs.activityNodes.every((node) => !node.isConnected),
      },
      sidebar: {
        destroyed: refs.sidebar?._destroyed ?? null,
        filterDetached: !refs.filterWrap?.isConnected,
        workflowState: refs.sidebar?._seenWorkflows?.size ?? null,
        agentRows: document.getElementById('agentList')?.children?.length ?? null,
        harborRows: document.getElementById('harborList')?.children?.length ?? null,
      },
      lateClipboardToasts: document.getElementById('toastContainer')?.children?.length ?? null,
      lateBiography: {
        identityKeys: lateBiography.identityKeys,
        nicknameSets: lateBiography.nicknameSets,
        nicknameEntries: renderer?._nicknames?.size ?? null,
        generationAdvanced: renderer
          ? renderer._biographyReadGeneration > lateBiography.generationBefore
          : null,
      },
      watcher: {
        running: refs.watcher?.running ?? null,
        pollTimerCleared: refs.watcher?.pollTimer == null,
        pollControllerCleared: refs.watcher?._pollController == null,
      },
      trail: {
        disposed: refs.trail?._disposed ?? null,
        pending: refs.trail?.pending?.length ?? null,
        cacheReleased: refs.trail?.cache == null,
        unsubscribers: refs.trail?._unsubscribers?.length ?? null,
      },
      avatars: {
        ...refs.avatarAudit,
        cardsDetached: refs.cards.every((card) => !card.isConnected),
        cardAvatarRefsCleared: refs.cards.every((card) => card._avatarCanvas == null),
      },
      assetStats,
      postDestroyBudget,
    };
  }, OWNER_KEYS);
}

async function runBoundedCleanupProbe(page) {
  return page.evaluate(async () => {
    const { App } = await import('/src/presentation/App.js');
    const app = new App();
    const never = new Promise(() => {});
    const events = [];
    let settleCalls = 0;
    const settleLifecycleTasks = app._settleLifecycleTasks.bind(app);
    app._settleLifecycleTasks = (tasks) => {
      settleCalls++;
      return settleLifecycleTasks(tasks, 25);
    };
    app._bootState = 'ready';
    app.topBar = {
      destroy() {
        events.push('topbar:stop');
        return never;
      },
    };
    app.biographyService = {
      stop() {
        events.push('biography:stop');
        return never;
      },
    };
    app.affinityService = {
      stop() {
        events.push('affinity:stop');
        return never;
      },
    };
    app.renderer = {
      trailRenderer: {
        dispose() {
          events.push('trail:dispose');
          return never;
        },
      },
      pauseForVisibility() {
        events.push('renderer:pause');
      },
      drainChronicleUpdates() {
        events.push('renderer:drain');
        return never;
      },
      hide() {
        events.push('renderer:hide');
      },
    };
    app.assets = {
      dispose() {
        events.push('assets:dispose');
        return never;
      },
    };
    app.chronicleStore = {
      close() {
        events.push('store:close');
      },
    };
    app._chroniclePruneState.promise = never;
    app._chronicleTasks.add(never);

    const startedAt = performance.now();
    const first = app.destroy();
    const stablePromise = first === app.destroy();
    let escapeHandle = null;
    const result = await Promise.race([
      first.then(() => ({ resolved: true })),
      new Promise(resolve => {
        escapeHandle = window.setTimeout(() => resolve({ resolved: false }), 750);
      }),
    ]);
    if (escapeHandle !== null) window.clearTimeout(escapeHandle);
    return {
      ...result,
      stablePromise,
      state: app._bootState,
      elapsedMs: performance.now() - startedAt,
      settleCalls,
      events,
    };
  });
}

async function runAvatarFallbackCleanupProbe(page) {
  return page.evaluate(async () => {
    const [{ AvatarCanvas }, { Compositor }, { Agent }] = await Promise.all([
      import('/src/presentation/shared/AvatarCanvas.js'),
      import('/src/presentation/character-mode/Compositor.js'),
      import('/src/domain/entities/Agent.js'),
    ]);
    const shared = Compositor._shared;
    const baseline = Compositor._sharedListeners.length;
    Compositor._shared = null;
    try {
      const avatar = new AvatarCanvas(new Agent({
        id: '__avatar_fallback_cleanup__',
        name: 'Fallback Avatar',
        provider: 'claude',
        model: 'claude',
        status: 'idle',
      }));
      const queued = Compositor._sharedListeners.length - baseline;
      avatar.destroy();
      return {
        queued,
        retainedAfterDestroy: Compositor._sharedListeners.length - baseline,
      };
    } finally {
      Compositor._shared = shared;
      Compositor._sharedListeners.splice(baseline);
    }
  });
}

async function runStoreDrainOrderingProbe(page) {
  return page.evaluate(async () => {
    const { App } = await import('/src/presentation/App.js');
    const app = new App();
    const events = [];
    let releaseChronicle;
    let releaseSpend;
    const chronicleDrain = new Promise(resolve => { releaseChronicle = resolve; });
    const spendDrain = new Promise(resolve => { releaseSpend = resolve; });
    app._bootState = 'ready';
    app.chronicleLog = {
      stop() {
        events.push('chronicle:stop');
        return chronicleDrain.then(() => events.push('chronicle:drained'));
      },
    };
    app.spendLedger = {
      stop() {
        events.push('spend:stop');
        return spendDrain.then(() => events.push('spend:drained'));
      },
    };
    app.chronicleStore = {
      close() {
        events.push('store:close');
      },
    };

    const destroy = app.destroy();
    await Promise.resolve();
    await Promise.resolve();
    const closedBeforeDrains = events.includes('store:close');
    releaseChronicle();
    await Promise.resolve();
    const closedAfterOneDrain = events.includes('store:close');
    releaseSpend();
    await destroy;
    return { closedBeforeDrains, closedAfterOneDrain, events };
  });
}

async function sameDocumentReboot(page) {
  const boot = await page.evaluate(async () => {
    const { App } = await import('/src/presentation/App.js');
    history.replaceState(null, '', location.pathname + location.search);
    const app = new App();
    window.__claudeVilleApp = app;
    const first = app.boot();
    const stablePromise = first === app.boot();
    await first;
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    // The audio route is built at boot idle; compare listeners once it exists.
    const routeDeadline = performance.now() + 8000;
    while (typeof window.__claudevilleAudio !== 'function') {
      if (performance.now() > routeDeadline) throw new Error('audio route was not built after reboot');
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    return { stablePromise, state: app._bootState };
  });
  // The first mount was primed before its baseline (the lazily loaded
  // Activity Panel among it); prime this one alike, so both compare the
  // same components.
  await primeInteractiveState(page);
  const ready = await runtimeSnapshot(page);
  const destroy = await page.evaluate(async () => {
    const app = window.__claudeVilleApp;
    const first = app.destroy();
    const stablePromise = first === app.destroy();
    await first;
    return { stablePromise, state: app._bootState };
  });
  const afterDestroy = await runtimeSnapshot(page);
  return { boot, ready, destroy, afterDestroy };
}

async function runDestroyDuringBootProbe(page) {
  return page.evaluate(async (ownerKeys) => {
    const [{ App }, { eventBus }] = await Promise.all([
      import('/src/presentation/App.js'),
      import('/src/domain/events/DomainEvent.js'),
    ]);
    const originalFetch = window.fetch;
    let manifestStartedResolve;
    const manifestStarted = new Promise(resolve => { manifestStartedResolve = resolve; });
    const app = new App();
    window.__claudeVilleApp = app;
    window.fetch = (input, init = {}) => {
      const url = String(input);
      if (!url.includes('assets/sprites/manifest.yaml')) return originalFetch(input, init);
      manifestStartedResolve();
      return new Promise((resolve, reject) => {
        if (init.signal?.aborted) {
          reject(new DOMException('Aborted', 'AbortError'));
          return;
        }
        init.signal?.addEventListener('abort', () => {
          reject(new DOMException('Aborted', 'AbortError'));
        }, { once: true });
      });
    };
    try {
      const boot = app.boot();
      await Promise.race([
        manifestStarted,
        new Promise((_, reject) => setTimeout(() => reject(new Error('manifest load did not start')), 5000)),
      ]);
      const destroy = app.destroy();
      const stableDestroyPromise = destroy === app.destroy();
      await Promise.all([boot, destroy]);
      return {
        stableDestroyPromise,
        state: app._bootState,
        destroyed: app._destroyed,
        ownersCleared: ownerKeys.every(key => app[key] == null),
        globalCleared: !window.__claudeVilleApp,
        eventBus: Object.fromEntries(
          [...eventBus.listeners.entries()]
            .map(([name, callbacks]) => [name, callbacks.size])
            .sort(([a], [b]) => a.localeCompare(b)),
        ),
        domListeners: window.__cvLifecycleListenerAudit?.snapshot?.() || [],
      };
    } finally {
      window.fetch = originalFetch;
      await app.destroy();
    }
  }, OWNER_KEYS);
}

async function runBootFailureProbe(page) {
  return page.evaluate(async (ownerKeys) => {
    const [{ App }, { eventBus }] = await Promise.all([
      import('/src/presentation/App.js'),
      import('/src/domain/events/DomainEvent.js'),
    ]);
    const originalFetch = window.fetch;
    const app = new App();
    window.__claudeVilleApp = app;
    window.fetch = (input, init) => {
      const url = String(input);
      if (url.includes('assets/sprites/manifest.yaml')) {
        return Promise.resolve({ ok: false, status: 503, text: async () => '' });
      }
      return originalFetch(input, init);
    };
    try {
      await app.boot();
    } finally {
      window.fetch = originalFetch;
    }
    // A failed boot stays up for its RETRY action (b063ece); the page's exit
    // destroys it, and that teardown must release everything.
    const keptForRetry = app._bootState === 'failed' && app._destroyed === false;
    await app.destroy();
    return {
      keptForRetry,
      state: app._bootState,
      destroyed: app._destroyed,
      ownersCleared: ownerKeys.every(key => app[key] == null),
      globalCleared: !window.__claudeVilleApp,
      eventBus: Object.fromEntries(
        [...eventBus.listeners.entries()]
          .map(([name, callbacks]) => [name, callbacks.size])
          .sort(([a], [b]) => a.localeCompare(b)),
      ),
      domListeners: window.__cvLifecycleListenerAudit?.snapshot?.() || [],
    };
  }, OWNER_KEYS);
}

// Before app scripts: every device's `lost` also settles from
// `__cvLoseDevice(device, info)`, the only way to reach the renderer's
// 'unknown' path, since a page can cause no loss but `destroy()`.
function installDeviceLossSeam() {
  const native = window.GPUDevice && Object.getOwnPropertyDescriptor(GPUDevice.prototype, 'lost');
  if (!native) return;
  const seams = new WeakMap();
  const seamFor = (device) => {
    if (!seams.has(device)) {
      let lose;
      const simulated = new Promise(resolve => { lose = resolve; });
      seams.set(device, { lose, lost: Promise.race([native.get.call(device), simulated]) });
    }
    return seams.get(device);
  };
  Object.defineProperty(GPUDevice.prototype, 'lost', { ...native, get() { return seamFor(this).lost; } });
  window.__cvLoseDevice = (device, info) => seamFor(device).lose(info);
}

async function runDeviceLossProbe(url, { lossReason, timeoutMs, headed }) {
  const browser = await launchChromium({ headless: !headed, args: gpuLaunchArgs() });
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 1000 }, deviceScaleFactor: 1 });
    page.setDefaultTimeout(timeoutMs);
    const errors = [];
    page.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
    page.on('pageerror', error => errors.push(error.stack || error.message));
    await page.addInitScript(installDeviceLossSeam);
    await page.goto(`${url}/?sim=1&scenario=dense-24-agents&renderer=webgpu`, { waitUntil: 'domcontentloaded', timeout: timeoutMs });
    await page.waitForFunction(() => ['ready', 'failed'].includes(window.__claudeVilleApp?._bootState));
    const start = await page.evaluate(() => {
      const { renderer } = window.__claudeVilleApp;
      return { mode: renderer?.worldRendererMode ?? null, reason: renderer?.worldBackendReason ?? null, active: renderer?.gpuWorld?.isActive?.() === true };
    });
    assert.deepEqual([start.mode, start.active], ['webgpu', true], `the device-loss probe needs an active WebGPU world: ${JSON.stringify(start)}`);
    await page.waitForFunction(() => window.__claudeVilleApp.renderer.presentGeneration > 0);

    await page.evaluate((reason) => {
      const { renderer } = window.__claudeVilleApp;
      const world = renderer.gpuWorld;
      const device = world.device;
      window.__cvLoss = { world, device, at: performance.now(), generation: null };
      if (reason === 'destroyed') device.destroy();
      else window.__cvLoseDevice(device, { reason: 'unknown', message: 'simulated transient loss' });
    }, lossReason);
    const lost = await (await page.waitForFunction(() => {
      const { world, device } = window.__cvLoss;
      if (!world.deviceLost) return false;
      // A lost device is dead; the simulated one must not outlive its loss.
      device.destroy();
      const { reason, message } = world.deviceLost;
      return { reason, message };
    })).jsonValue();

    const recovered = await (await page.waitForFunction((reason) => {
      const loss = window.__cvLoss;
      const { renderer } = window.__claudeVilleApp;
      const rebuilt = reason === 'unknown'
        ? loss.world.isActive() && loss.world.device !== loss.device
        : renderer.worldRendererMode === 'webgl' && renderer.gpuWorld?.isActive?.() === true;
      if (!rebuilt) return false;
      // Several paints on the recovered world, not one frame already in flight.
      loss.generation ??= renderer.presentGeneration;
      if (renderer.presentGeneration < loss.generation + 5) return false;
      return {
        mode: renderer.worldRendererMode,
        sameWorld: renderer.gpuWorld === loss.world,
        deviceRebuilds: loss.world.deviceRebuilds,
        failure: loss.world.failure?.stage ?? null,
        agents: renderer.agentSprites.size,
        recoveredMs: Math.round(performance.now() - loss.at),
      };
    }, lossReason)).jsonValue();
    assert.deepEqual(errors, [], `device loss logged errors:\n${errors.join('\n')}`);
    return { lost, recovered };
  } finally {
    await browser.close();
  }
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const browserErrors = [];
  // Autoplay needs a real gesture, as for a fresh user: every enable path
  // must count as one.
  const server = await resolveServer(options.url);
  const baseUrl = server.baseUrl;
  const browser = await launchChromium({
    headless: !options.headed,
    args: ['--autoplay-policy=user-gesture-required'],
  }).catch(async (error) => {
    await server.stop();
    throw error;
  });

  try {
    let deviceLossProbe = null;
    if (options.lossReason) {
      deviceLossProbe = await runDeviceLossProbe(baseUrl, options);
      const { recoveredMs, ...recovered } = deviceLossProbe.recovered;
      assert.equal(deviceLossProbe.lost.reason, options.lossReason);
      if (options.lossReason === 'unknown') assert.equal(deviceLossProbe.lost.message, 'simulated transient loss');
      assert.deepEqual(recovered, options.lossReason === 'unknown'
        ? { mode: 'webgpu', sameWorld: true, deviceRebuilds: 1, failure: null, agents: 24 }
        : { mode: 'webgl', sameWorld: false, deviceRebuilds: 0, failure: 'device', agents: 24 },
      `the World did not recover from a '${options.lossReason}' device loss (${recoveredMs} ms)`);
    }

    // Alone in the browser: see runArmedChipProbe.
    const { startMs: armedStartMs, ...armedChipProbe } = await runArmedChipProbe(browser, baseUrl, options.timeoutMs);
    assert.deepEqual(armedChipProbe, {
      bootState: 'ready',
      armed: { enabled: true, contextState: null, soundState: 'armed', chipState: 'armed' },
      firstClick: { enabled: true, contextState: 'running', soundState: 'playing', withinOneSecond: true },
      secondClickDisabled: true,
    }, 'the first click on an armed chip must start sound, never turn it off');

    const context = await browser.newContext({
      viewport: { width: 1440, height: 1000 },
      deviceScaleFactor: 1,
      reducedMotion: 'reduce',
    });
    const page = await context.newPage();
    page.setDefaultTimeout(options.timeoutMs);
    page.on('console', (message) => {
      if (message.type() === 'error') browserErrors.push(`console: ${message.text()}`);
    });
    page.on('pageerror', (error) => browserErrors.push(`pageerror: ${error.stack || error.message}`));

    await installListenerAudit(page);
    await page.goto(baseUrl, { waitUntil: 'domcontentloaded', timeout: options.timeoutMs });
    await page.waitForFunction(() => {
      const state = window.__claudeVilleApp?._bootState;
      return state === 'ready' || state === 'failed';
    });
    const state = await page.evaluate(() => window.__claudeVilleApp?._bootState);
    assert.equal(state, 'ready', `app boot state was ${state}`);

    const bootAudioProbe = await runBootAudioRouteProbe(page);
    assert.deepEqual(bootAudioProbe, {
      available: true,
      enabled: false,
      contextState: null,
      soundState: 'off',
      cuesPlayed: 1,
      captioned: true,
    }, 'the signal route and captions must exist from boot idle, with no AudioContext');
    await page.waitForFunction(() => typeof window.__claudeVillePerf?.canvasBudget === 'function');

    const bootIdentity = await page.evaluate(() => {
      const app = window.__claudeVilleApp;
      return app.boot() === app.boot();
    });
    assert.equal(bootIdentity, true, 'boot() must return one stable promise');

    await primeInteractiveState(page);
    const watcherProbe = await runSessionWatcherProbe(page);
    assert.deepEqual(watcherProbe, {
      singleFlight: true,
      abortedOnStop: true,
      running: false,
      pollTimerCleared: true,
      pollControllerCleared: true,
      pollPromiseCleared: true,
      managerMessages: 0,
      usageEvents: 0,
      connectCalls: 1,
      disconnectCalls: 1,
      listenerCountsRestored: true,
    });
    const sessionDetailsProbe = await runSessionDetailsAbortProbe(page);
    assert.equal(sessionDetailsProbe.before.activeRequests, 1);
    assert.equal(sessionDetailsProbe.before.inFlightEntries, 1);
    assert.equal(sessionDetailsProbe.afterClear.activeRequests, 0);
    assert.equal(sessionDetailsProbe.afterClear.inFlightEntries, 0);
    assert.equal(sessionDetailsProbe.afterClear.cacheEntries, 0, 'late session detail repopulated the cleared cache');
    assert.equal(sessionDetailsProbe.single.oldAborted, true, 'per-agent deletion did not abort its request');
    assert.equal(sessionDetailsProbe.single.marker, 'new', 'older detail response overwrote the replacement request');
    assert.equal(sessionDetailsProbe.batch.requestAborted, false, 'deleting one batch member aborted unrelated detail work');
    assert.equal(sessionDetailsProbe.batch.deletedCached, false, 'deleted batch detail repopulated the cache');
    assert.equal(sessionDetailsProbe.batch.keptCached, true, 'unrelated batch detail was discarded');
    const actualAudioProbe = await runActualAudioLifecycleProbe(page);
    assert.deepEqual(actualAudioProbe, {
      available: true,
      runningState: 'running',
      runningSoundState: 'playing',
      blurState: 'running',
      blurRunning: true,
      focusState: 'running',
      signalsBlurState: 'suspended',
      signalsFocusRunning: true,
      hiddenState: 'suspended',
      hiddenRunning: true,
      hiddenPaused: true,
      // UI-6: paused by the hidden page after a gesture reads `away` (it
      // resumes on return with no click), never `armed`.
      hiddenSoundState: 'away',
      wake: {
        woke: true,
        ranDuringWake: true,
        resuspended: true,
        summonsPlayed: true,
      },
      visibleState: 'running',
      visibleRunning: true,
      visiblePaused: false,
    });
    const audioProbe = await runAudioLifecycleProbe(page);
    assert.deepEqual(audioProbe, {
      startedOnce: true,
      blurKeptPlaying: true,
      suspendedWhileHidden: true,
      resumedInPlace: true,
      rebuiltAfterLongAbsence: true,
      noStartAfterDestroy: true,
      disposedOnce: true,
    });
    const frameProbe = await runFrameFailureProbe(page);
    assert.equal(frameProbe.updateTrip.paused, true);
    assert.equal(frameProbe.updateTrip.scheduled, 2, 'update trip scheduled another failing frame');
    assert.equal(frameProbe.updateTrip.lastEvent?.paused, true, 'update trip was rate-limited out of telemetry');
    assert.equal(frameProbe.updateTrip.lastEvent?.stage, 'update');
    assert.equal(frameProbe.updateRecovered, true);
    assert.equal(frameProbe.renderTrip.paused, true);
    assert.equal(frameProbe.renderTrip.scheduled, 2, 'render trip scheduled another failing frame');
    assert.equal(frameProbe.renderTrip.lastEvent?.paused, true, 'render trip was rate-limited out of telemetry');
    assert.equal(frameProbe.renderTrip.lastEvent?.stage, 'render');
    assert.equal(frameProbe.renderRecovered, true);
    assert.equal(frameProbe.contextResets, 3, 'render failures did not reset context state');
    const contextProbe = await runContextRecoveryProbe(page);
    assert.deepEqual(contextProbe.lost, {
      defaultPrevented: false,
      contextLost: true,
      frameStopped: true,
      volatilePixels: 0,
    });
    assert.equal(contextProbe.restored.contextLost, false);
    assert.equal(contextProbe.restored.contextReady, true);
    assert.equal(contextProbe.restored.framePending, true);
    assert.ok(contextProbe.restored.volatilePixels > 0, 'context restore did not rebuild volatile buffers');

    const cdp = await context.newCDPSession(page);
    const nativeJsEventListeners = async () => {
      let floor = Infinity;
      for (let sample = 0; sample < 3; sample++) {
        await page.evaluate(async () => {
          const dbs = new Set([
            window.__claudeVilleApp?.chronicleStore?.db,
            window.__chronicle?.db,
          ].filter(Boolean));
          await Promise.all([...dbs].map((db) => new Promise((resolve) => {
            const names = [...db.objectStoreNames];
            if (!names.length) { resolve(); return; }
            const tx = db.transaction(names, 'readonly');
            const done = () => {
              clearTimeout(timer);
              tx.oncomplete = tx.onabort = tx.onerror = null;
              resolve();
            };
            const timer = setTimeout(() => { try { tx.abort(); } catch {} done(); }, 3000);
            tx.oncomplete = tx.onabort = tx.onerror = done;
            for (const name of names) tx.objectStore(name).count();
          })));
        });
        await cdp.send('HeapProfiler.collectGarbage');
        const { jsEventListeners } = await cdp.send('Memory.getDOMCounters');
        floor = Math.min(floor, jsEventListeners);
      }
      return floor;
    };

    const before = await runtimeSnapshot(page);
    const nativeListenersBeforeSwitches = await nativeJsEventListeners();
    assert.equal(before.perf.hasCanvasBudget, true, '__claudeVillePerf.canvasBudget must be installed');
    assert.ok(before.perf.canvasBudget, 'canvas budget diagnostics must be available');
    assert.ok(before.perf.canvasBudget.visibleCanvasPixels > 0, 'world canvas must have a backing store');
    assert.ok(
      before.perf.canvasBudget.visibleCanvasPixels <= before.perf.canvasBudget.budgets.maxMainCanvasPixels,
      'world canvas exceeds its main-canvas budget',
    );
    assert.ok(before.perf.canvasBudget.cacheStats?.assets, 'asset cache diagnostics must be exposed');
    assert.ok(before.perf.canvasBudget.runtime, 'world lifecycle diagnostics must be exposed');

    const finalMode = await switchModes(page, options.count);
    const afterSwitches = await runtimeSnapshot(page);
    const nativeListenersAfterSwitches = await nativeJsEventListeners();
    assert.ok(
      nativeListenersAfterSwitches <= nativeListenersBeforeSwitches + Math.max(12, Math.floor(options.count / 2)),
      `native jsEventListeners grew across ${options.count} mode switches: ${nativeListenersBeforeSwitches} -> ${nativeListenersAfterSwitches}`,
    );
    assert.deepEqual(afterSwitches.eventBus, before.eventBus, 'mode switches changed event-bus listener counts');
    assert.deepEqual(
      listenerCounts(ownerDomListeners(afterSwitches.domListeners)),
      listenerCounts(ownerDomListeners(before.domListeners)),
      'mode switches changed owner DOM listener counts',
    );
    assert.equal(afterSwitches.perf.hasCanvasBudget, true, 'mode switches removed canvas diagnostics');

    const avatarFallbackCleanup = await runAvatarFallbackCleanupProbe(page);
    assert.deepEqual(avatarFallbackCleanup, {
      queued: 1,
      retainedAfterDestroy: 0,
    }, 'destroyed fallback avatars remained queued for a future compositor');

    const destroyProbe = await prepareDestroyProbe(page);
    assert.ok(destroyProbe.cards > 0, 'destroy probe needs at least one dashboard card');
    assert.ok(destroyProbe.avatars > 0, 'destroy probe needs at least one avatar');
    assert.equal(destroyProbe.selectionSet, true, 'destroy probe did not prime selection echo');
    const destroyed = await destroyAndInspect(page);
    assert.equal(destroyed.identityWhileDestroying, true, 'destroy() promise changed while running');
    assert.equal(destroyed.identityAfterDestroy, true, 'destroy() promise changed after completion');
    assert.equal(destroyed.bootState, 'destroyed');
    assert.equal(destroyed.destroyed, true);
    assert.ok(Object.values(destroyed.ownersCleared).every(Boolean), 'one or more app owner references remain');
    assert.deepEqual(destroyed.dashboard, {
      cards: 0,
      sections: 0,
      pendingAvatars: 0,
      destroyed: true,
    });
    assert.deepEqual(destroyed.activity, {
      destroyed: true,
      panelRefCleared: true,
      heroRefCleared: true,
      ownedNodesDetached: true,
    });
    assert.deepEqual(destroyed.sidebar, {
      destroyed: true,
      filterDetached: true,
      workflowState: 0,
      agentRows: 0,
      harborRows: 0,
    });
    assert.equal(destroyed.lateClipboardToasts, 0, 'late clipboard completion created a toast after destroy');
    assert.deepEqual(destroyed.lateBiography, {
      identityKeys: [
        // An unnamed session's identity is its session id (v0.51.0).
        'anonymous:claude:browser-lifecycle-late-biography',
        'villager:claude:lifecycle-late-channel',
      ],
      nicknameSets: 0,
      nicknameEntries: 0,
      generationAdvanced: true,
    }, 'late biography completion repopulated a retired renderer');
    assert.deepEqual(destroyed.watcher, {
      running: false,
      pollTimerCleared: true,
      pollControllerCleared: true,
    });
    assert.equal(destroyed.trail.disposed, true);
    assert.equal(destroyed.trail.pending, 0);
    assert.equal(destroyed.trail.cacheReleased, true);
    assert.equal(destroyed.trail.unsubscribers, 0);
    assert.equal(destroyed.avatars.destroyed, destroyed.avatars.expected);
    assert.equal(destroyed.avatars.cardsDetached, true);
    assert.equal(destroyed.avatars.cardAvatarRefsCleared, true);
    assert.ok(destroyed.assetStats, 'asset cache stats unavailable after destroy');
    assert.equal(destroyed.assetStats.bitmaps, 0);
    assert.equal(destroyed.assetStats.masks, 0);
    assert.equal(destroyed.assetStats.outlines, 0);
    assert.equal(destroyed.assetStats.missing, 0);
    assert.equal(destroyed.postDestroyBudget.volatilePixels, 0);
    assert.equal(destroyed.postDestroyBudget.retainedAssetPixels, 0);

    const afterDestroy = await runtimeSnapshot(page);
    assert.equal(afterDestroy.globals.app, false);
    assert.equal(afterDestroy.globals.chronicle, false);
    assert.equal(afterDestroy.globals.cameraSet, false);
    assert.equal(afterDestroy.perf.hasCanvasBudget, false, 'canvas diagnostics survived app teardown');
    assert.deepEqual(
      afterDestroy.eventBus,
      PERSISTENT_EVENT_BUS_LISTENERS,
      'app-owned event-bus listeners survived app teardown',
    );
    assert.deepEqual(ownerDomListeners(afterDestroy.domListeners), [], 'owner DOM listeners survived app teardown');
    assert.equal(afterDestroy.cards.dom, 0);
    assert.equal(afterDestroy.cards.sections, 0);
    assert.equal(afterDestroy.cards.avatarCanvases, 0);
    assert.equal(afterDestroy.panel.open, false);
    assert.equal(afterDestroy.canvas.width, 0);
    assert.equal(afterDestroy.canvas.height, 0);
    assert.equal(afterDestroy.ui.selectionEcho, false);
    assert.equal(browserErrors.length, 0, browserErrors.join('\n'));

    const storeDrainOrdering = await runStoreDrainOrderingProbe(page);
    assert.equal(storeDrainOrdering.closedBeforeDrains, false);
    assert.equal(storeDrainOrdering.closedAfterOneDrain, false);
    assert.deepEqual(storeDrainOrdering.events, [
      'chronicle:stop',
      'spend:stop',
      'chronicle:drained',
      'spend:drained',
      'store:close',
    ]);

    const boundedCleanup = await runBoundedCleanupProbe(page);
    assert.equal(boundedCleanup.resolved, true, 'never-settling cleanup blocked destroy()');
    assert.equal(boundedCleanup.stablePromise, true, 'bounded cleanup changed the destroy() promise');
    assert.equal(boundedCleanup.state, 'destroyed');
    assert.equal(boundedCleanup.settleCalls, 3);
    assert.ok(boundedCleanup.elapsedMs < 750, `bounded cleanup took ${boundedCleanup.elapsedMs}ms`);
    assert.deepEqual(boundedCleanup.events, [
      'topbar:stop',
      'biography:stop',
      'affinity:stop',
      'renderer:pause',
      'renderer:drain',
      'trail:dispose',
      'renderer:hide',
      'assets:dispose',
      'store:close',
    ], 'cleanup producers were not stopped before bounded waits and store close');

    const reboot = await sameDocumentReboot(page);
    assert.deepEqual(reboot.boot, { stablePromise: true, state: 'ready' });
    assert.equal(reboot.ready.mode, 'character');
    assert.equal(reboot.ready.ui.characterDisplay, '');
    assert.equal(reboot.ready.ui.dashboardDisplay, 'none');
    assert.equal(reboot.ready.ui.characterActive, true);
    assert.equal(reboot.ready.ui.dashboardActive, false);
    assert.equal(reboot.ready.ui.selectionEcho, false);
    assert.ok(reboot.ready.canvas.width > 0 && reboot.ready.canvas.height > 0, 'second mount did not restore canvas backing');
    assert.deepEqual(reboot.ready.eventBus, before.eventBus, 'second mount duplicated or omitted event-bus listeners');
    assert.deepEqual(
      listenerCounts(ownerDomListeners(reboot.ready.domListeners)),
      listenerCounts(ownerDomListeners(before.domListeners)),
      'second mount duplicated or omitted owner DOM listeners',
    );
    assert.deepEqual(reboot.destroy, { stablePromise: true, state: 'destroyed' });
    assert.deepEqual(reboot.afterDestroy.eventBus, PERSISTENT_EVENT_BUS_LISTENERS);
    assert.deepEqual(ownerDomListeners(reboot.afterDestroy.domListeners), []);
    assert.equal(reboot.afterDestroy.canvas.width, 0);
    assert.equal(reboot.afterDestroy.canvas.height, 0);
    assert.equal(reboot.afterDestroy.ui.selectionEcho, false);
    assert.equal(browserErrors.length, 0, browserErrors.join('\n'));

    const destroyDuringBoot = await runDestroyDuringBootProbe(page);
    assert.equal(destroyDuringBoot.stableDestroyPromise, true);
    assert.equal(destroyDuringBoot.state, 'destroyed');
    assert.equal(destroyDuringBoot.destroyed, true);
    assert.equal(destroyDuringBoot.ownersCleared, true);
    assert.equal(destroyDuringBoot.globalCleared, true);
    assert.deepEqual(destroyDuringBoot.eventBus, PERSISTENT_EVENT_BUS_LISTENERS);
    assert.deepEqual(ownerDomListeners(destroyDuringBoot.domListeners), []);
    assert.equal(browserErrors.length, 0, browserErrors.join('\n'));

    const errorsBeforeFailureProbe = browserErrors.length;
    const bootFailure = await runBootFailureProbe(page);
    assert.equal(bootFailure.keptForRetry, true, 'a failed boot keeps the app for its retry action');
    assert.equal(bootFailure.state, 'failed');
    assert.equal(bootFailure.destroyed, true);
    assert.equal(bootFailure.ownersCleared, true);
    assert.equal(bootFailure.globalCleared, true);
    assert.deepEqual(bootFailure.eventBus, PERSISTENT_EVENT_BUS_LISTENERS);
    assert.deepEqual(ownerDomListeners(bootFailure.domListeners), []);
    const failureErrors = browserErrors.slice(errorsBeforeFailureProbe);
    assert.ok(failureErrors.some(message => message.includes('[App] boot failed')),
      'failure injection did not reach the App boot error boundary');
    assert.equal(
      failureErrors.every(message => message.includes('[App] boot failed')),
      true,
      failureErrors.join('\n'),
    );

    console.log(JSON.stringify({
      ok: true,
      url: baseUrl,
      switches: options.count,
      finalMode,
      cardsExercised: destroyProbe.cards,
      avatarsExercised: destroyProbe.avatars,
      usedSyntheticCard: destroyProbe.syntheticCard,
      listenerEventsBeforeDestroy: Object.keys(before.eventBus).length,
      canvas: {
        visiblePixels: before.perf.canvasBudget.visibleCanvasPixels,
        volatilePixels: before.perf.canvasBudget.volatilePixels,
        cacheCounts: before.perf.canvasBudget.cacheCounts,
      },
      sessionDetails: before.sessionDetails,
      sessionDetailsProbe,
      bootAudioProbe,
      armedChipProbe: { ...armedChipProbe, startMs: armedStartMs },
      actualAudioProbe,
      audioProbe,
      frameProbe,
      contextProbe,
      avatarFallbackCleanup,
      storeDrainOrdering,
      boundedCleanup,
      reboot: { boot: reboot.boot, destroy: reboot.destroy },
      destroyDuringBoot: { state: destroyDuringBoot.state, ownersCleared: destroyDuringBoot.ownersCleared },
      bootFailure: { state: bootFailure.state, ownersCleared: bootFailure.ownersCleared },
      watcherProbe,
      ...(deviceLossProbe ? { deviceLossProbe } : {}),
    }, null, 2));
  } finally {
    await browser.close();
    await server.stop();
  }
}

main().catch((error) => {
  console.error(`[browser-lifecycle] FAIL: ${error.stack || error.message || error}`);
  process.exitCode = 1;
});
