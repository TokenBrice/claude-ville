#!/usr/bin/env node
// README marketing screenshots from the `readme-showcase` sim scenario:
// world day/night, winter aurora, building sheet with cutaway interior,
// dashboard, activity panel, SOUND popover with the Town band playing, and
// the 1280x640 social card. Needs the server on :4000.
// Output: docs/assets/github/*.png with --write, else output/playwright/marketing-*.png.
import { gpuLaunchArgs, launchChromium } from '../smoke/support/chromium.mjs';
import { prepareNightCapture } from '../smoke/support/night-capture.mjs';
import { resolveServer } from '../smoke/support/world-bench.mjs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PNG } from 'pngjs';

const repoRoot = fileURLToPath(new URL('../..', import.meta.url));
if (process.argv.includes('--help') || process.argv.includes('-h')) {
    console.log('Usage: node scripts/world/capture-marketing.mjs [--write] [--url=<url>] [--help]');
    process.exit(0);
}
const write = process.argv.includes('--write');
const urlArg = process.argv.find((arg) => arg.startsWith('--url='))?.slice('--url='.length) || null;
const outDir = write ? join(repoRoot, 'docs', 'assets', 'github') : join(repoRoot, 'output', 'playwright');
const prefix = write ? '' : 'marketing-';
let url = '';
// Sim session ids: the scenario's `readme-` ids plus the adapter-shaped
// thread ids (`deepseek-dsth_…`, `zai-glmth_…`, `antigravity-…`).
const SIM_SESSION_ID_PREFIXES = ['readme-', 'deepseek-', 'zai-', 'antigravity-'];
const isSimSessionId = (id) => SIM_SESSION_ID_PREFIXES.some((p) => id?.startsWith(p));
mkdirSync(outDir, { recursive: true });

// Projection.js: tileToWorld with 64x32 tiles. Zoom snaps to the 1/2/3 pixel grid.
const TILE_HALF_WIDTH = 32;
const TILE_HALF_HEIGHT = 16;
const HERO = { tileX: 15, tileY: 19, zoom: 1 };
const WINTER_AURORA_HERO = { tileX: 4.5, tileY: 8.5, zoom: 1 };
const ARCHIVE_INSPECT = { tileX: 10.5, tileY: 16.5, zoom: 2 };
const DAY_HOUR = 10.5;
const NIGHT_HOUR = 22;
// Pin a mid-summer date before boot so the island renders lush summer foliage
// and sunlit shadow geometry regardless of the capture host's calendar date.
// Starting just past local midnight keeps the topbar label at TOKENS SEEN TODAY.
const CAPTURE_EPOCH_MS = new Date(2026, 6, 15, 0, 0, 10).getTime();
const WINTER_EPOCH_MS = new Date(2026, 0, 15, 0, 0, 10).getTime();
const CAPTURE_STARTED_REAL_MS = Date.now();
const SOLAR_SITE = { lat: 45, lon: 0, dayShift: { sunriseShift: 0, sunsetShift: 0 } };
const EXPECTED_AGENT_COUNT = 37;

// Sim agents have no transcript on the server; give the selected agent's
// panel the tool history, messages and usage a real Codex session reports.
function astraDetail() {
    const now = CAPTURE_EPOCH_MS + (Date.now() - CAPTURE_STARTED_REAL_MS);
    const at = (secondsAgo) => now - secondsAgo * 1000;
    return {
        toolHistory: [
            { tool: 'exec_command', detail: 'rg -n "manifest" src/harbor', ts: at(210) },
            { tool: 'Read', detail: 'src/harbor/ManifestRenderer.js', ts: at(180) },
            { tool: 'update_plan', detail: 'Split ledger rows by branch', ts: at(140) },
            { tool: 'apply_patch', detail: 'src/harbor/LedgerRows.js', ts: at(95) },
            { tool: 'exec_command', detail: 'npm run test -- ledger', ts: at(60) },
            { tool: 'apply_patch', detail: 'src/harbor/ManifestRenderer.js', ts: at(12) },
        ],
        messages: [
            { role: 'assistant', text: 'Ledger rows now split per branch; 14 tests pass. Moving the manifest renderer onto the new rows next.', ts: at(58) },
        ],
        tokenUsage: {
            input: 356000,
            output: 28400,
            cacheRead: 1410000,
            contextWindow: 396000,
            contextWindowMax: 1050000,
            turnCount: 37,
        },
    };
}

function optimizePng(filePath, { maxBytes = null } = {}) {
    try {
        execFileSync('oxipng', ['-o', '3', '--strip', 'safe', '--quiet', filePath], { stdio: 'ignore' });
    } catch {
        const png = PNG.sync.read(readFileSync(filePath));
        for (let i = 3; i < png.data.length; i += 4) png.data[i] = 255;
        const optimized = PNG.sync.write(png, { colorType: 2, deflateLevel: 9, filterType: -1 });
        if (optimized.length < statSync(filePath).size) writeFileSync(filePath, optimized);
    }
    if (maxBytes && statSync(filePath).size >= maxBytes) {
        try {
            execFileSync('pngquant', ['--quality=85-100', '--speed', '1', '--force', '--output', filePath, filePath], { stdio: 'ignore' });
            try {
                execFileSync('oxipng', ['-o', '3', '--strip', 'safe', '--quiet', filePath], { stdio: 'ignore' });
            } catch { /* optional */ }
        } catch { /* fall through to assertion if still above limit */ }
    }
    return statSync(filePath).size;
}

async function createMarketingContext(browser, targetEpochMs, requests) {
    const ctx = await browser.newContext({ viewport: { width: 1920, height: 1200 }, deviceScaleFactor: 1 });
    // Auto-camera off so framing sticks; first-run hint already seen;
    // offset Date to target season while keeping elapsed clocks advancing normally.
    await ctx.addInitScript((epochMs) => {
        const RealDate = Date;
        const offset = epochMs - RealDate.now();
        class ShiftedDate extends RealDate {
            constructor(...args) {
                if (args.length === 0) super(RealDate.now() + offset);
                else super(...args);
            }
            static now() { return RealDate.now() + offset; }
        }
        ShiftedDate.UTC = RealDate.UTC;
        ShiftedDate.parse = RealDate.parse;
        window.Date = ShiftedDate;
        localStorage.setItem('cv-auto-camera', '0');
        localStorage.setItem('claudeville.firstRunHint.worldControls.v1', '1');
    }, targetEpochMs);
    // Keep all API traffic inside the fixture, including dashboard batch polling.
    await ctx.route('**/api/**', (route) => {
        const request = route.request();
        const { pathname, searchParams } = new URL(request.url());
        requests.push(pathname);
        let body = {};
        if (pathname === '/api/session-detail') {
            assert.ok(isSimSessionId(searchParams.get('sessionId')));
            body = searchParams.get('sessionId') === 'readme-astra' ? astraDetail() : {};
        } else if (pathname === '/api/session-details') {
            const items = request.postDataJSON().items;
            assert.ok(items.every(item => isSimSessionId(item.sessionId)));
            body = { details: Object.fromEntries(items.map(item => [item.key, item.sessionId === 'readme-astra' ? astraDetail() : {}])) };
        } else {
            throw new Error(`Unexpected API request in simulation: ${pathname}`);
        }
        return route.fulfill({ contentType: 'application/json', body: JSON.stringify(body) });
    });
    return ctx;
}

async function bootWebGpuWorld(page, errors) {
    await page.goto(url, { waitUntil: 'networkidle' });
    await page.waitForFunction(() => window.__claudeVilleApp?._bootState === 'ready' && window.cameraSet && window.__claudeVilleAtmosphere, null, { timeout: 60_000 });
    await page.waitForFunction(() => {
        const d = window.__claudeVilleApp?.renderer?.gpuWorld?.getDiagnostics?.()?.frontier;
        return d?.enabled && ['surfaceDepth', 'mirror', 'ripples', 'shafts', 'wind'].every(name => {
            const pass = d.passes?.[name];
            if (pass?.error) throw new Error(`${name} failed to prepare: ${pass.error}`);
            return pass?.ready;
        }) && (d.featureMask & 5) === 5;
    }, null, { timeout: 60_000 });
    const backend = await page.evaluate(() => {
        const app = window.__claudeVilleApp;
        const diag = app.renderer.gpuWorld?.getDiagnostics?.() || null;
        return {
            mode: app.renderer.worldRendererMode,
            active: app.renderer.gpuWorld?.isActive?.(),
            adapter: diag?.adapter || null,
            frontierMask: diag?.frontier?.featureMask ?? 0,
            agents: app.world.agents.size,
            simulated: app.simMode,
        };
    });
    assert.equal(backend.simulated, true);
    assert.equal(backend.agents, EXPECTED_AGENT_COUNT);
    assert.equal(backend.mode, 'webgpu');
    assert.equal(backend.active, true);
    assert.ok(backend.adapter, 'WebGPU hardware adapter identity must be available');
    assert.notEqual(backend.adapter.fallback, true, 'Use a hardware WebGPU adapter for representative captures');
    const adapterLabel = [backend.adapter.vendor, backend.adapter.architecture, backend.adapter.device, backend.adapter.description].filter(Boolean).join(' ');
    assert.doesNotMatch(adapterLabel, /swiftshader|llvmpipe|software/i, 'Use a hardware GPU for representative captures');
    assert.deepEqual(errors, [], 'Browser errors during WebGPU boot');
    // Automation timing is not a product performance claim; retain the SIMULATED label.
    await page.addStyleTag({ content: '#statFps { visibility: hidden !important; }' });
    return backend;
}

async function applyMarketingPolish(page) {
    // Marketing-only polish without altering shared golden fixtures in WorldScenarios.js:
    // 1. Showcase GPT-6.3 Astra on the two Astra villagers (same sprite/palette/pricing as 6.2).
    // 2. Record deterministic post-baseline token progress so TOKENS SEEN TODAY shows live activity.
    const tokensText = await page.evaluate(async () => {
        const app = window.__claudeVilleApp;
        const { eventBus } = await import('/src/domain/events/DomainEvent.js');
        const { EVENTS } = await import('/src/domain/events/eventNames.js');
        for (const id of ['readme-astra', 'readme-vega']) {
            const agent = app.world.agents.get(id);
            if (!agent) continue;
            agent.update({ model: 'gpt-6.3-astra' });
            eventBus.emit(EVENTS.AGENT_UPDATED, agent);
        }
        app.spendLedger?.sample?.(Date.now());
        for (const agent of app.world.agents.values()) {
            if (!agent.isWorking || !agent.tokens) continue;
            const prev = agent.tokens;
            const nextTokens = {
                input: Math.round((prev.input || 0) * 1.24) + 12000,
                output: Math.round((prev.output || 0) * 1.24) + 1800,
                cacheRead: Math.round((prev.cacheRead || 0) * 1.22),
                cacheWrite: prev.cacheWrite || 0,
                contextWindow: prev.contextWindow || 0,
                contextWindowMax: prev.contextWindowMax || 0,
                turnCount: (prev.turnCount || 0) + 2,
                availability: prev.availability || 'observed',
            };
            agent.update({ tokens: nextTokens });
            eventBus.emit(EVENTS.AGENT_UPDATED, agent);
        }
        app.spendLedger?.sample?.(Date.now());
        app.topBar?._renderSpend?.(false);
        return document.querySelector('#statTokens')?.textContent?.trim() || '';
    });
    assert.ok(tokensText && tokensText !== '0' && tokensText !== '–', `Expected non-zero TOKENS SEEN TODAY, got "${tokensText}"`);
    return tokensText;
}

async function waitTerrainSettled(page, timeoutMs = 60_000) {
    await page.waitForFunction(() => {
        const r = window.__claudeVilleApp?.renderer;
        const stats = r?.assets?.cacheStats?.();
        return !r?._terrainRestage && !r?.assets?.isLoading && !(Number(stats?.pending) > 0);
    }, null, { timeout: timeoutMs }).catch(async (err) => {
        const diag = await page.evaluate(() => {
            const r = window.__claudeVilleApp?.renderer;
            return {
                terrainRestage: Boolean(r?._terrainRestage),
                assetsLoading: Boolean(r?.assets?.isLoading),
                assetStats: r?.assets?.cacheStats?.() || null,
                season: r?._terrainSeason || null,
                mode: r?.worldRendererMode || null,
            };
        });
        throw new Error(`${err.message} (diag=${JSON.stringify(diag)})`);
    });
}

async function refreshAgentRecency(page) {
    // Keep simulated working agents naturally active so long capture sequences
    // never show stale "silent 2m" or uniform "0s" sidebar tags on live workers.
    await page.evaluate(async () => {
        const app = window.__claudeVilleApp;
        const { eventBus } = await import('/src/domain/events/DomainEvent.js');
        const { EVENTS } = await import('/src/domain/events/eventNames.js');
        const now = Date.now();
        let idx = 0;
        for (const agent of app.world.agents.values()) {
            if (!agent.isWorking) continue;
            const ageMs = (14 + ((idx * 7) % 29)) * 1000;
            idx += 1;
            agent.lastSessionActivity = now - ageMs;
            agent.lastActive = now - ageMs;
            agent.activityAgeMs = ageMs;
            eventBus.emit(EVENTS.AGENT_UPDATED, agent);
        }
    });
}

// Headless Vulkan Chromium does not copy the WebGPU swapchain surface into
// CDP `page.screenshot()`, leaving `#worldFxCanvas` transparent while DOM chrome
// and `#worldOverlayCanvas` capture normally. Pause on a freshly rendered rAF
// tick, read the exact WebGPU `composite` target from the hardware GPU, and
// stage it at `z-index: 1` inside `#worldStack` for the instant of the capture
// so WebGPU + Frontier + `#worldCanvas` sky/aurora + `#worldOverlayCanvas` + DOM
// composite on one synchronized frame.
async function withWebGpuBackdrop(page, captureFn) {
    const staged = await page.evaluate(async () => {
        const app = window.__claudeVilleApp;
        const r = app?.renderer;
        const gpu = r?.gpuWorld;
        const charMode = document.getElementById('characterMode');
        if (!gpu?.isActive?.() || !charMode || getComputedStyle(charMode).display === 'none') {
            return { staged: false };
        }
        const nextRaf = () => new Promise((resolve) => requestAnimationFrame(() => resolve()));
        await nextRaf();
        await nextRaf();
        r._stopLoop?.();
        try {
            const targets = await gpu.debugCaptureTargets({ includeAttribution: false });
            if (!targets?.composite || !targets.width || !targets.height) {
                throw new Error('WebGPU debugCaptureTargets returned empty composite buffer');
            }
            const rgba = new Uint8ClampedArray(targets.composite.length);
            rgba.set(targets.composite);
            // WebGPU composite uses premultiplied alpha so the sky band above the
            // sea horizon stays transparent (`alpha = 0`), revealing `#worldCanvas`
            // (painted alpine ridges, Milky Way, and winter aurora) at z-index 0.
            // Unpremultiply into straight RGBA for Canvas 2D `putImageData`.
            for (let i = 0; i < rgba.length; i += 4) {
                const a = rgba[i + 3];
                if (a > 0 && a < 255) {
                    const inv = 255 / a;
                    rgba[i] = Math.min(255, Math.round(rgba[i] * inv));
                    rgba[i + 1] = Math.min(255, Math.round(rgba[i + 1] * inv));
                    rgba[i + 2] = Math.min(255, Math.round(rgba[i + 2] * inv));
                }
            }
            const distinct = new Set();
            const step = Math.max(1, Math.floor((targets.width * targets.height) / 1024));
            for (let p = 0; p < targets.width * targets.height; p += step) {
                const i = p * 4;
                if (rgba[i + 3] === 0) continue;
                distinct.add((rgba[i] << 16) | (rgba[i + 1] << 8) | rgba[i + 2]);
            }
            if (distinct.size < 16) {
                throw new Error(`Degenerate WebGPU composite readback: only ${distinct.size} distinct colors`);
            }
            const stage = document.createElement('canvas');
            stage.id = '__cvMarketingWebGpuBackdrop';
            stage.width = targets.width;
            stage.height = targets.height;
            stage.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;z-index:1;pointer-events:none;image-rendering:pixelated;';
            const ctx2d = stage.getContext('2d');
            ctx2d.putImageData(new ImageData(rgba, targets.width, targets.height), 0, 0);
            const fx = document.getElementById('worldFxCanvas');
            const stack = document.getElementById('worldStack');
            if (!stack) throw new Error('#worldStack missing');
            if (fx) {
                fx.dataset.cvPrevVisibility = fx.style.visibility || '';
                fx.style.visibility = 'hidden';
            }
            stack.insertBefore(stage, document.getElementById('worldOverlayCanvas') || null);
            await nextRaf();
            await nextRaf();
            return { staged: true, width: targets.width, height: targets.height, distinctColors: distinct.size };
        } catch (err) {
            r._startLoop?.();
            throw err;
        }
    });
    try {
        return await captureFn(staged);
    } finally {
        if (staged?.staged) {
            await page.evaluate(() => {
                document.getElementById('__cvMarketingWebGpuBackdrop')?.remove();
                const fx = document.getElementById('worldFxCanvas');
                if (fx) {
                    fx.style.visibility = fx.dataset.cvPrevVisibility || '';
                    delete fx.dataset.cvPrevVisibility;
                }
                window.__claudeVilleApp?.renderer?._startLoop?.();
            });
        }
    }
}

// Unified Chromium launcher (`CLAUDEVILLE_CHROME`, bundled Chromium, or system Chrome) with host GPU flags.
let server = null;
let browser = null;
let ctx = null;
let winterCtx = null;
let cardCtx = null;
try {
    server = await resolveServer(urlArg || process.env.CLAUDEVILLE_URL || null);
    url = `${server.baseUrl}/?sim=1&scenario=readme-showcase&renderer=webgpu&frontier=1&fxScale=native`;
    browser = await launchChromium({
        headless: true,
        args: ['--autoplay-policy=no-user-gesture-required', ...gpuLaunchArgs()],
    });
    const requests = [];
    const errors = [];
    ctx = await createMarketingContext(browser, CAPTURE_EPOCH_MS, requests);
    const page = await ctx.newPage();
    page.on('pageerror', (e) => errors.push(e.message));
    page.on('console', (message) => {
        if (message.type() === 'error') errors.push(message.text());
    });

    const path = (name) => join(outDir, `${prefix}${name}.png`);
    async function shot(targetPage, name, { clip = null } = {}) {
        await targetPage.evaluate(() => document.querySelectorAll('.toast').forEach((toast) => toast.remove()));
        assert.deepEqual(errors, [], 'Browser errors must be resolved before publishing screenshots');
        return withWebGpuBackdrop(targetPage, async () => {
            if (clip) return (await targetPage.screenshot({ clip })).toString('base64');
            await targetPage.screenshot({ path: path(name) });
            const size = optimizePng(path(name));
            console.log(`${prefix}${name}.png (${(size / 1024).toFixed(0)} KB)`);
            return null;
        });
    }
    async function sky(targetPage, hour, { knots = null, freeze = true } = {}) {
        await targetPage.evaluate(([h, site, timelineKnots, shouldFreeze]) => {
            const a = window.__claudeVilleAtmosphere;
            a.setSolarSite(site);
            a.setTimelineMode('fixed');
            a.setHour(h);
            if (timelineKnots) a.setTimelineKnots(timelineKnots);
            a.setWeather({ type: 'clear', intensity: 0, cloudCover: 0, windX: 0.2, seed: 4242 });
            if (shouldFreeze) a.freeze();
            window.__claudeVilleApp?.renderer?.gpuWorld?.qualityLadder?.setOverride?.(0);
        }, [hour, SOLAR_SITE, knots, freeze]);
    }
    async function frame(targetPage, { tileX, tileY, zoom }, settle = 1400) {
        const x = (tileX - tileY) * TILE_HALF_WIDTH;
        const y = (tileX + tileY) * TILE_HALF_HEIGHT;
        await targetPage.evaluate(([a, b, z]) => window.cameraSet({ x: a, y: b, zoom: z }), [x, y, zoom]);
        await waitTerrainSettled(targetPage);
        await targetPage.waitForTimeout(settle);
    }

    const backend = await bootWebGpuWorld(page, errors);
    const tokensSeen = await applyMarketingPolish(page);
    console.log('Capture renderer:', backend, 'tokensSeenToday:', tokensSeen);
    // Let the crowd walk to its buildings and settle into its stations.
    await page.waitForTimeout(20000);

    // Hero: the whole Three Waters core (Archive, Command, stone bridge, Forge, Tavern, Harbor) at 1x.
    await sky(page, DAY_HOUR);
    await frame(page, HERO);
    await refreshAgentRecency(page);
    await shot(page, 'world-day');

    // Social card source: world canvas only, centered cleanly from live canvas bounds.
    const canvasBox = await page.locator('#worldCanvas').boundingBox();
    assert.ok(canvasBox && canvasBox.width >= 1280 && canvasBox.height >= 640, 'World canvas must cover 1280x640 social card crop');
    const cardClip = {
        x: Math.round(canvasBox.x + (canvasBox.width - 1280) / 2),
        y: Math.round(canvasBox.y + (canvasBox.height - 640) / 2 + 24),
        width: 1280,
        height: 640,
    };
    const cardSource = await shot(page, 'card-source', { clip: cardClip });

    // Summer night hero right after day hero (before opening panels/hovers):
    // deep-blue night grade, firelight pools, lit guild rooms, Frontier reflections.
    await sky(page, NIGHT_HOUR);
    await frame(page, HERO, 1800);
    const nightCapture = await prepareNightCapture(page, { force: true });
    assert.equal(nightCapture.ladderLevel, 0, `world-night must capture at FULL quality ladder (got ${nightCapture.ladderLevel})`);
    console.log('world-night capture:', {
        phase: nightCapture.phase,
        ladderLevel: nightCapture.ladderLevel,
        settled: nightCapture.settled,
        reason: nightCapture.reason,
        waitedMs: nightCapture.waitedMs,
        workingTotal: nightCapture.workingTotal,
    });
    await refreshAgentRecency(page);
    await shot(page, 'world-night');

    // Return to daylight for Dashboard, Activity Panel, Building Sheet, and Sound Popover.
    await sky(page, DAY_HOUR);
    await frame(page, HERO, 1000);
    await refreshAgentRecency(page);

    await page.click('#btnModeDashboard');
    await page.waitForTimeout(2500);
    await shot(page, 'dashboard');

    await page.click('#btnModeCharacter');
    await page.waitForTimeout(2000);
    await refreshAgentRecency(page);
    const astra = page.locator('.sidebar__agent-select[data-agent-id="readme-astra"]');
    await astra.scrollIntoViewIfNeeded();
    await astra.click();
    await page.waitForTimeout(3000);
    await shot(page, 'activity-panel');
    await page.click('#panelClose');
    await page.waitForTimeout(800);

    // Building Sheet + lifted-roof cutaway interior: Grand Lore Archive at 2x.
    await frame(page, ARCHIVE_INSPECT, 1400);
    await refreshAgentRecency(page);
    await page.evaluate(async () => {
        const app = window.__claudeVilleApp;
        const { eventBus, BUILDING_EVENTS } = await import('/src/domain/events/DomainEvent.js');
        const archive = app.renderer.buildingRenderer?.buildings?.find((b) => b.type === 'archive');
        if (!archive) throw new Error('Archive building not found');
        eventBus.emit(BUILDING_EVENTS.SELECTED, archive);
    });
    await page.waitForTimeout(2500);
    await shot(page, 'building-sheet');
    await page.click('#panelClose');
    await page.waitForTimeout(800);

    // Open the sound menu and choose Town band.
    await frame(page, HERO);
    await refreshAgentRecency(page);
    await page.click('#topbarSoundMenu');
    await page.waitForSelector('#soundPanel:not([hidden])');
    await page.click('#soundPanel [data-preset="townBand"]');
    await page.waitForFunction(() => document.querySelector('#soundPanel [data-preset="townBand"]')?.getAttribute('aria-checked') === 'true');
    await page.waitForTimeout(4000);
    await shot(page, 'sound-popover');
    await page.keyboard.press('Escape');
    await page.evaluate(() => document.activeElement?.blur?.());
    await page.waitForTimeout(500);
    await ctx.close();
    ctx = null;

    // Winter aurora night: fresh mid-winter context with snow-laden roofs & clear aurora sky.
    winterCtx = await createMarketingContext(browser, WINTER_EPOCH_MS, requests);
    const winterPage = await winterCtx.newPage();
    winterPage.on('pageerror', (e) => errors.push(e.message));
    winterPage.on('console', (message) => {
        if (message.type() === 'error') errors.push(message.text());
    });
    await bootWebGpuWorld(winterPage, errors);
    await applyMarketingPolish(winterPage);
    const snowKnot = (minute) => ({
        minute, type: 'rain', intensity: 0.78, precipitation: 0.85,
        cloudCover: 0.94, fog: 0.14, windX: -0.25, frozen: true,
    });
    // Pin snow history across the whole day (constant snowCover/snowBucket so terrain
    // bakes once) while pinning clear night sky for auroraGateOpen.
    await sky(winterPage, NIGHT_HOUR, {
        knots: [snowKnot(0), snowKnot(1439)],
        freeze: true,
    });
    await winterPage.waitForTimeout(20000);
    await frame(winterPage, WINTER_AURORA_HERO, 1800);
    const winterNightCapture = await prepareNightCapture(winterPage, { force: true });
    assert.equal(winterNightCapture.ladderLevel, 0, `world-winter-aurora must capture at FULL quality ladder (got ${winterNightCapture.ladderLevel})`);
    await refreshAgentRecency(winterPage);
    const winterState = await winterPage.evaluate(() => {
        const r = window.__claudeVilleApp?.renderer;
        return {
            season: r?._terrainSeason || null,
            snowCover: r?._groundState?.snowCover ?? 0,
            horizonY: r?.skyRenderer?._horizonY ?? null,
        };
    });
    console.log('world-winter-aurora capture:', winterState, {
        phase: winterNightCapture.phase,
        settled: winterNightCapture.settled,
        workingTotal: winterNightCapture.workingTotal,
    });
    assert.equal(winterState.season, 'winter', 'Expected winter season for aurora capture');
    assert.ok(winterState.snowCover >= 0.5, `Expected settled winter snow cover, got ${winterState.snowCover}`);
    await shot(winterPage, 'world-winter-aurora');
    await winterCtx.close();
    winterCtx = null;

    cardCtx = await browser.newContext({ viewport: { width: 1280, height: 640 }, deviceScaleFactor: 1 });
    const card = await cardCtx.newPage();
    await card.setContent(`<!doctype html><html><body style="margin:0;position:relative;width:1280px;height:640px;overflow:hidden;background:#0b0f14">
      <img src="data:image/png;base64,${cardSource}" style="position:absolute;inset:0;width:1280px;height:640px"/>
      <div style="position:absolute;inset:0;background:linear-gradient(180deg, rgba(8,6,10,0) 45%, rgba(8,6,10,0.6) 70%, rgba(8,6,10,0.92) 100%)"></div>
      <div style="position:absolute;left:56px;bottom:48px;font-family:Georgia,'Times New Roman',serif">
        <div style="font-size:72px;font-weight:700;color:#f5c86e;letter-spacing:1px;line-height:1;text-shadow:0 2px 12px rgba(0,0,0,.6)">ClaudeVille</div>
        <div style="font-size:32px;color:#f2ead9;margin-top:14px;text-shadow:0 1px 6px rgba(0,0,0,.6)">Your coding agents, one living village</div>
        <div style="font:18px Arial,sans-serif;color:#d2c5ab;margin-top:18px;letter-spacing:2px">LOCAL &nbsp;·&nbsp; READ-ONLY &nbsp;·&nbsp; 10 PROVIDERS</div>
      </div>
    </body></html>`);
    await card.waitForTimeout(400);
    await card.screenshot({ path: path('claudeville-og-card') });
    const cardBytes = optimizePng(path('claudeville-og-card'), { maxBytes: 1_000_000 });
    assert.ok(cardBytes < 1_000_000, `GitHub social previews must be under 1 MB (got ${cardBytes} bytes)`);
    console.log(`${prefix}claudeville-og-card.png (${(cardBytes / 1024).toFixed(0)} KB)`);

    assert.deepEqual(errors, []);
    console.log('Synthetic API requests:', [...new Set(requests)]);
    console.log('errors: none');
} finally {
    try { await cardCtx?.close(); } catch { /* best-effort cleanup */ }
    try { await winterCtx?.close(); } catch { /* best-effort cleanup */ }
    try { await ctx?.close(); } catch { /* best-effort cleanup */ }
    try { await browser?.close(); } catch { /* best-effort cleanup */ }
    try { await server?.stop(); } catch { /* best-effort cleanup */ }
}
