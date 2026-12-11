// Hardware companion to verify:render. Drive real world frames and the shell
// against the same local fixture. No provider sessions or log files are read.
import assert from 'node:assert/strict';
import path from 'node:path';
import { launchChromium } from './support/chromium.mjs';
import { startIsolatedServer } from './support/isolated-server.mjs';
import { makeTempDir } from '../tests/support/tmp.mjs';

const out = makeTempDir('claudeville-lamplighters-');
const errors = [];
console.log('Lamplighters evidence', out);

async function boot(browser, url, options) {
    const page = await browser.newPage(options);
    page.setDefaultTimeout(30_000);
    page.on('pageerror', e => errors.push(e.message));
    page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });
    await page.goto(url + '?sim=1&scenario=readme-showcase');
    await page.waitForFunction(() => {
        const app = window.__claudeVilleApp;
        return app?._bootState === 'ready' && app.renderer.presentGeneration > 0
            && getComputedStyle(document.getElementById('worldStack')).opacity === '1';
    });
    return page;
}

async function followReader(page, motion) {
    const reader = await page.waitForFunction(() => {
        const cast = window.__claudeVilleApp.renderer._sortedSprites;
        return cast.find(s => s._poseCell?.group === 'read' && s.agent.status === 'working')?.agent.id;
    });
    const id = await reader.jsonValue();
    const signal = ({ id, active, selected }) => {
        const r = window.__claudeVilleApp.renderer;
        const sprite = r._sortedSprites.find(s => s.agent.id === id);
        const beacons = r._attentionLayout?.beacons.filter(b => b.id === id);
        return sprite && beacons?.length === Number(active) && (!selected || sprite.selected)
            && (active || (sprite._poseCell?.group === 'read'
                && !r._attentionLayout.plates.some(p => p.ids.includes(id))));
    };
    await page.evaluate(id => {
        window.__claudeVilleApp.world.updateAgent(id, {
            status: 'waiting_on_user', waitReason: 'approval', awaitingSince: Date.now(),
            promptDetail: 'May I continue reading the ledger?',
        });
    }, id);
    await page.waitForFunction(signal, { id, active: true });
    await page.evaluate(async id => {
        const { emitAgentSelected } = await import('/src/presentation/shared/AgentSelection.js');
        emitAgentSelected(window.__claudeVilleApp.world.agents.get(id));
    }, id);
    await page.waitForFunction(signal, { id, active: true, selected: true });
    await page.screenshot({ path: path.join(out, 'wait-' + motion + '.png') });
    await page.evaluate(id => {
        window.__claudeVilleApp.world.updateAgent(id, {
            status: 'working', currentTool: 'Read', waitReason: null, awaitingSince: null, promptDetail: '',
        });
    }, id);
    await page.waitForFunction(signal, { id, active: false, selected: true });
    console.log('Reader resumed', motion, id);
}

async function denseLedger(page) {
    await page.locator('#btnModeDashboard').click();
    await page.locator('.dash-card__select').first().waitFor();
    await page.evaluate(() => {
        const app = window.__claudeVilleApp;
        const dash = app.dashboardRenderer;
        dash._tapes.openedAt = Date.now() - 610_000;
        for (const agent of app.world.agents.values()) {
            agent.workingSet = [{ path: 'src/ledger.js', op: 'edit' }];
            agent.taskProgress = { total: 5, completed: 2 };
            dash._tapes.observe(agent);
        }
        dash.render();
    });
    await page.locator('.dashboard__grid--has-work.dashboard__grid--has-tape:not(.dashboard__grid--tape-5m)').waitFor();
    const widths = await page.evaluate(() => {
        const grid = document.getElementById('dashboardGrid');
        const edges = [...grid.querySelectorAll('.dash-card__select')].map(el => el.getBoundingClientRect().right);
        return { width: grid.clientWidth, overflow: grid.scrollWidth - grid.clientWidth, right: Math.max(...edges) };
    });
    console.log('Dashboard at 1280', widths);
    assert.ok(widths.overflow <= 1 && widths.right <= 1280);
    await page.screenshot({ path: path.join(out, 'dense.png') });
    await page.evaluate(() => {
        const d = window.__claudeVilleApp.dashboardRenderer;
        d._statusFilters.add('working');
        d._providerFilters.add('claude');
        d._onSharedFilterChanged({ query: 'rowan', matches: [{ agentId: 'readme-rowan' }] });
        d.render();
    });
    await page.keyboard.press('a');
    await page.waitForFunction(() => {
        const d = window.__claudeVilleApp.dashboardRenderer;
        const card = document.activeElement.closest('.dash-card');
        return card?.dataset.agentId === d._selectedAgentId && d._attentionRevealId === d._selectedAgentId
            && card?.querySelector('.dash-card__call-exception')?.hidden === false;
    });
    await page.screenshot({ path: path.join(out, 'outside.png') });
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => {
        const d = window.__claudeVilleApp.dashboardRenderer;
        return !d._attentionRevealId && d.cards.size === 1 && d._searchQuery === 'rowan'
            && d._providerFilters.has('claude') && d._statusFilters.has('working');
    });
    console.log('Filtered attention and return passed');
}

async function longRequest(page) {
    await page.evaluate(async () => {
        const { emitAgentSelected } = await import('/src/presentation/shared/AgentSelection.js');
        const world = window.__claudeVilleApp.world;
        world.updateAgent('readme-moss', { promptDetail: 'Confirm the following change in the Archive. '.repeat(60) });
        emitAgentSelected(world.agents.get('readme-moss'));
    });
    await page.getByText('Full request', { exact: true }).first().tap();
    const dims = await page.evaluate(() => {
        const body = document.querySelector('#activityPanel .activity-panel__body');
        const tabs = document.querySelector('#activityPanel .activity-panel__tabs').getBoundingClientRect();
        const top = tabs.top;
        body.scrollTop = body.scrollHeight;
        return { top, bottom: tabs.bottom, visible: body.clientHeight, scroll: body.scrollTop,
            pinned: top === document.querySelector('#activityPanel .activity-panel__tabs').getBoundingClientRect().top };
    });
    console.log('Mobile sheet at 375 × 667', dims);
    assert.ok(dims.top > 0 && dims.bottom < 667 && dims.visible > 60 && dims.scroll > dims.visible && dims.pinned);
    await page.screenshot({ path: path.join(out, 'long-request.png') });
}

const server = await startIsolatedServer();
let browser;
try {
    browser = await launchChromium({ headless: true });
    for (const reducedMotion of ['reduce', 'no-preference']) {
        const page = await boot(browser, server.baseUrl + '/', { viewport: { width: 1280, height: 800 }, reducedMotion });
        try {
            await followReader(page, reducedMotion);
            if (reducedMotion === 'reduce') await denseLedger(page);
        } catch (error) {
            console.error(await page.evaluate(() => {
                const app = window.__claudeVilleApp;
                return { selected: app.dashboardRenderer?._selectedAgentId, focus: document.activeElement.className,
                    reads: app.renderer._sortedSprites.filter(s => s.agent.currentTool === 'Read')
                        .map(s => [s.agent.id, s.agent.status, s._poseCell?.group, s.selected]),
                    beacons: app.renderer._attentionLayout?.beacons.map(b => b.id) };
            }), errors);
            throw error;
        } finally { await page.close(); }
    }
    const mobile = await boot(browser, server.baseUrl + '/m/', {
        viewport: { width: 375, height: 667 }, isMobile: true, hasTouch: true, reducedMotion: 'reduce',
    });
    await longRequest(mobile);
    assert.deepEqual(errors, []);
} finally {
    await browser?.close();
    await server.stop();
}
