import { FolioLayoutElement as MiniElement, installFolioGlobals, raster } from './support/dashboard-folio-dom.mjs';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

import {
    EMPTY_COVERAGE_MASK,
    setCoverageQuarter,
} from '../../claudeville/src/infrastructure/ChronicleStore.js';
import { summarizeDay } from '../../claudeville/src/application/ChronicleLog.js';
import { sessionDetailsService } from '../../claudeville/src/presentation/shared/SessionDetailsService.js';
import { ActivityPanel, PANEL_TOOL_VISIBLE, PANEL_MESSAGE_VISIBLE } from '../../claudeville/src/presentation/shared/ActivityPanel.js';
import {
    TAPESTRY_BANDS,
    decodeTapestryCoverage,
    decodeTapestryCoverageHours,
    extractTapestryStats,
    renderChronicleTapestry,
} from '../../claudeville/src/presentation/shared/ChronicleTapestry.js';
import {
    ChroniclePanel,
    SUN_ARC_DEFAULT_WIDTH,
    SUN_ARC_HEIGHT,
    decodeCoverageMask,
    encodeCoverageMask,
    sunArcBackingWidth,
} from '../../claudeville/src/presentation/shared/ChroniclePanel.js';
import {
    HOURS_PER_DAY,
    HOURS_STRIP_HEIGHT,
    HOURS_STRIP_WIDTH,
    HOUR_CELL_H,
    HOUR_CELL_PITCH,
    HOUR_CELL_W,
    ProjectHoursLedger,
    TAPE_INK,
    paintHoursStrip,
    paintHoursStripCanvas,
} from '../../claudeville/src/presentation/dashboard-mode/ObservedCallTape.js';
import { DashboardRenderer } from '../../claudeville/src/presentation/dashboard-mode/DashboardRenderer.js';

const activityCssUrl = new URL('../../claudeville/css/activity-panel.css', import.meta.url);
const dashboardCssUrl = new URL('../../claudeville/css/dashboard.css', import.meta.url);
const modalCssUrl = new URL('../../claudeville/css/modal.css', import.meta.url);

function buildActivityPanelShell() {
    const body = new MiniElement('body');
    const idOf = (el, id) => { el.id = id; return el; };

    const panelEl = idOf(new MiniElement('aside'), 'activityPanel');
    const header = new MiniElement('div');
    header.className = 'activity-panel__header';
    const agentInfo = new MiniElement('div');
    agentInfo.className = 'activity-panel__agent-info';
    const closeBtn = idOf(new MiniElement('button'), 'panelClose');
    const actions = new MiniElement('span');
    actions.appendChild(closeBtn);
    const statusLine = new MiniElement('div');
    statusLine.appendChild(idOf(new MiniElement('span'), 'panelAgentStatus'));
    agentInfo.append(
        idOf(new MiniElement('span'), 'panelAgentName'),
        actions,
        statusLine,
        idOf(new MiniElement('div'), 'panelProvenance'),
    );
    header.appendChild(agentInfo);

    const meta = new MiniElement('div');
    meta.className = 'activity-panel__meta';
    for (const [rowId, valId] of [
        ['panelLevelRow', 'panelLevel'],
        ['panelTeamRow', 'panelTeam'],
        ['panelMoodRow', 'panelMood'],
        ['panelLastActiveRow', 'panelLastActive'],
        ['panelModeRow', 'panelMode'],
    ]) {
        const row = idOf(new MiniElement('div'), rowId);
        row.appendChild(idOf(new MiniElement('span'), valId));
        meta.appendChild(row);
    }

    const costSec = new MiniElement('div');
    costSec.className = 'activity-panel__section';
    costSec.dataset.section = 'cost-tokens';
    const tokenUsage = idOf(new MiniElement('div'), 'panelTokenUsage');
    const barWrap = new MiniElement('div');
    barWrap.className = 'activity-panel__context-bar-wrap';
    barWrap.appendChild(idOf(new MiniElement('div'), 'panelContextBar'));
    const tokenGrid = idOf(new MiniElement('div'), 'panelTokenGrid');
    for (const id of ['panelInputTokens', 'panelOutputTokens', 'panelCacheRead', 'panelCacheCreate', 'panelCacheHit', 'panelTurnCount']) {
        tokenGrid.appendChild(idOf(new MiniElement('span'), id));
    }
    const statWrap = new MiniElement('div');
    statWrap.append(idOf(new MiniElement('span'), 'panelContextNumeral'), idOf(new MiniElement('span'), 'panelContextSize'));
    const costRow = idOf(new MiniElement('div'), 'panelCostRow');
    costRow.append(idOf(new MiniElement('span'), 'panelEstCost'), idOf(new MiniElement('span'), 'panelCostLabel'));
    tokenUsage.append(statWrap, costRow, barWrap, tokenGrid, idOf(new MiniElement('div'), 'panelNoUsage'));
    costSec.appendChild(tokenUsage);

    const curSec = new MiniElement('div');
    curSec.className = 'activity-panel__section';
    curSec.dataset.section = 'current-tool';
    const curTool = idOf(new MiniElement('div'), 'panelCurrentTool');
    for (const cls of ['activity-panel__tool-icon', 'activity-panel__tool-name', 'activity-panel__tool-input']) {
        const span = new MiniElement('span');
        span.className = cls;
        curTool.appendChild(span);
    }
    curSec.appendChild(curTool);

    const histSec = new MiniElement('div');
    histSec.className = 'activity-panel__section';
    histSec.dataset.section = 'tool-history';
    histSec.appendChild(idOf(new MiniElement('div'), 'panelToolHistory'));

    const msgSec = new MiniElement('div');
    msgSec.className = 'activity-panel__section';
    msgSec.dataset.section = 'messages';
    msgSec.appendChild(idOf(new MiniElement('div'), 'panelMessages'));

    panelEl.append(header, meta, costSec, curSec, histSec, msgSec);
    body.appendChild(panelEl);

    const findById = (root, targetId) => {
        if (!root || root.nodeType !== 1) return null;
        if (root.id === targetId) return root;
        for (const child of root.children || []) {
            const hit = findById(child, targetId);
            if (hit) return hit;
        }
        return null;
    };

    const doc = Object.assign(new EventTarget(), {
        body,
        activeElement: null,
        hidden: true,
        getElementById: (id) => findById(body, id),
        createElement: (tag) => {
            const el = new MiniElement(tag);
            if (tag === 'canvas') {
                const { ctx } = raster(64, 64, { record: true });
                el.getContext = () => ctx;
            }
            return el;
        },
        createElementNS: (_ns, tag) => new MiniElement(tag),
        createTextNode: (textContent) => ({ nodeType: 3, textContent, remove() {} }),
        querySelectorAll: () => [],
    });

    return { body, doc, panelEl, header, meta, costSec, curSec, histSec, msgSec, tokenUsage, tokenGrid };
}

// ── Finding 1 & 2: ActivityPanel remount + freshness placement ───────────────

test('mobile activity sheet scrolls expanded approvals and session metadata below the tabs', (t) => {
    const { doc, panelEl, meta } = buildActivityPanelShell();
    doc.documentElement = { dataset: { cvProfile: 'mobile' } };
    const original = [...panelEl.children];
    installFolioGlobals(t, { Node: MiniElement, window: new EventTarget(), document: doc });
    const panel = new ActivityPanel();
    const full = new MiniElement('details');
    full.open = true;
    full.textContent = 'Long approval request '.repeat(50);
    panel._callFullEl.appendChild(full);
    panel._callCardEl.hidden = false;
    assert.ok(panel._bodyEl.contains(full));
    assert.ok(panel._bodyEl.contains(meta));
    assert.equal(panel._tabsEl.nextSibling, panel._bodyEl);
    panel.setActiveTab('work');
    assert.equal(panel._tabPanels.work.hidden, false);
    panel.destroy();
    assert.deepEqual(panelEl.children, original);
});

test('W4-Fix-C (P1): ActivityPanel.destroy() restores original shell sections and token grid so remounting succeeds cleanly', (t) => {
    const { doc, panelEl, header, meta, costSec, curSec, histSec, msgSec, tokenUsage, tokenGrid } = buildActivityPanelShell();
    installFolioGlobals(t, {
        Node: MiniElement,
        Image: class MockImage { set src(_) {} },
        window: new EventTarget(),
        document: doc,
    });

    const appearance = { pants: '#3b4252', shirt: '#5e81ac', skin: '#e8c4a0', hair: '#4c3a2d' };
    const agent = {
        id: 'agent-1',
        name: 'Ada',
        status: 'working',
        provider: 'claude',
        projectPath: '/repo/claude-ville',
        gitBranch: 'main',
        currentTool: 'Edit',
        currentToolInput: 'src/app.js',
        appearance,
    };

    const panel1 = new ActivityPanel({ toast: { show() {}, destroy() {} } });
    panel1.show(agent);
    assert.equal(panel1._bodyEl.contains(curSec), true);
    assert.equal(panel1._ledgerDetailsEl.contains(tokenGrid), true);

    panel1.destroy();

    // Every original shell section and panelTokenGrid must be connected back in original order.
    assert.deepEqual(
        panelEl.children,
        [header, meta, costSec, curSec, histSec, msgSec],
        'destroy() must restore the exact original shell children in order',
    );
    assert.equal(doc.getElementById('panelCurrentTool')?.isConnected, true);
    assert.equal(doc.getElementById('panelToolHistory')?.isConnected, true);
    assert.equal(doc.getElementById('panelMessages')?.isConnected, true);
    assert.equal(doc.getElementById('panelTokenGrid')?.parentNode, tokenUsage);
    assert.equal(panelEl.querySelector('.activity-panel__tabs'), null);
    assert.equal(panelEl.querySelector('.activity-panel__body'), null);
    assert.equal(panelEl.querySelector('.activity-panel__ledger-details'), null);
    assert.equal(panelEl.querySelector('.activity-panel__freshness'), null);
    assert.equal(panelEl.querySelector('.activity-panel__repo-line'), null);

    // Remounting a second ActivityPanel on the restored shell must succeed without throwing.
    const panel2 = new ActivityPanel({ toast: { show() {}, destroy() {} } });
    assert.ok(panel2._toolEls.name, 'remounted ActivityPanel finds panelCurrentTool children');
    panel2.show(agent);
    assert.equal(panel2._toolEls.name.textContent, 'Edit');
    assert.equal(panelEl.querySelectorAll('.activity-panel__ledger-details').length, 1);

    panel2.destroy();
    assert.deepEqual(panelEl.children, [header, meta, costSec, curSec, histSec, msgSec]);
});

test('W4-Fix-C (P2): Observation freshness sits inside .activity-panel__body below pinned tabs so tabs never jump', async (t) => {
    const { doc, header } = buildActivityPanelShell();
    let panel;
    installFolioGlobals(t, {
        Node: MiniElement,
        Image: class MockImage { set src(_) {} },
        window: new EventTarget(),
        document: doc,
    }, () => panel?.destroy());
    panel = new ActivityPanel({ toast: { show() {}, destroy() {} } });

    assert.equal(header.contains(panel._detailFreshnessEl), false, 'freshness line must NOT live in pinned header above tabs');
    assert.equal(panel._bodyEl.contains(panel._detailFreshnessEl), true, 'freshness line sits inside scrollable body below pinned tabs');
    assert.equal(panel._bodyEl.firstChild, panel._detailFreshnessEl, 'freshness line leads the scrollable body');
    assert.equal(panel._detailFreshnessEl.hidden, true);

    // Toggling freshness never alters header or tab container structure.
    const headerChildCount = header.children.length;
    panel._detailFreshnessEl.textContent = 'Cached · updated 12s ago';
    panel._detailFreshnessEl.hidden = false;
    assert.equal(header.children.length, headerChildCount);

    // Switching to building view hides agent freshness banner.
    panel.showBuilding({ type: 'forge', label: 'Forge', district: 'craft' });
    assert.equal(panel._detailFreshnessEl.hidden, true);

    // Still ZERO nested vertical scrollbars in activity-panel.css.
    const css = await readFile(activityCssUrl, 'utf8');
    const stripped = css.replace(/\/\*[\s\S]*?\*\//g, '');
    const scrollers = [];
    for (const match of stripped.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
        if (/\boverflow(?:-y)?\s*:\s*(?:auto|scroll)\b/i.test(match[2])) {
            scrollers.push(match[1].trim().replace(/\s+/g, ' '));
        }
    }
    assert.deepEqual(scrollers, ['.activity-panel__body']);
});

// ── Finding 3: Tapestry coverage decoder ─────────────────────────────────────

test('W4-Fix-C (P1): Tapestry decodes 24-hex, 96-bitstring, { hours }, and typed coverage masks accurately in ledger and sun-arc', () => {
    const emptyHex = '0'.repeat(24);
    assert.equal(emptyHex, EMPTY_COVERAGE_MASK);
    const hour0Hex = setCoverageQuarter(EMPTY_COVERAGE_MASK, 0); // '0'.repeat(23) + '1'
    const hour23Hex = '1' + '0'.repeat(23); // quarter 92 -> hour 23
    const emptyBits = '0'.repeat(96);
    const hour0Bits = '1' + '0'.repeat(95);

    // Empty masks MUST report 0 covered hours (never 24!).
    assert.equal(extractTapestryStats({ events: [], coverage: emptyHex }).hours, 0);
    assert.equal(extractTapestryStats({ events: [], coverage: emptyBits }).hours, 0);
    assert.equal(extractTapestryStats({ events: [], coverage: { mask: emptyHex } }).hours, 0);
    assert.equal(extractTapestryStats({ events: [], coverage: { hours: new Array(24).fill(0) } }).hours, 0);
    assert.equal(extractTapestryStats({ events: [], coverage: new Uint8Array(24) }).hours, 0);
    assert.equal(extractTapestryStats({ events: [], coverage: new Uint8Array(96) }).hours, 0);

    // Single-hour masks MUST report exactly 1 covered hour on the exact expected hour.
    assert.equal(extractTapestryStats({ events: [], coverage: hour0Hex }).hours, 1);
    assert.equal(extractTapestryStats({ events: [], coverage: hour23Hex }).hours, 1);
    assert.equal(extractTapestryStats({ events: [], coverage: hour0Bits }).hours, 1);
    assert.equal(extractTapestryStats({ events: [], coverage: { hours: [1, ...new Array(23).fill(0)] } }).hours, 1);

    const hoursFromHour0 = decodeTapestryCoverageHours(hour0Hex);
    assert.equal(hoursFromHour0[0], 1);
    assert.equal([...hoursFromHour0].reduce((a, b) => a + b, 0), 1);

    const hoursFromHour23 = decodeTapestryCoverageHours(hour23Hex);
    assert.equal(hoursFromHour23[23], 1);
    assert.equal([...hoursFromHour23].reduce((a, b) => a + b, 0), 1);

    // Parity with ChroniclePanel.decodeCoverageMask across all formats.
    const packed = encodeCoverageMask([1, 0, 0, 0, ...new Array(92).fill(0)]);
    for (const sample of [emptyHex, hour0Hex, hour23Hex, emptyBits, hour0Bits, packed, new Uint8Array(24), { hours: [1, ...new Array(23).fill(0)] }]) {
        assert.deepEqual([...decodeTapestryCoverage(sample)], [...decodeCoverageMask(sample)]);
    }

    // Sun-arc ribbon inside renderChronicleTapestry MUST paint bare linen (no sky) for '0'.repeat(24).
    const emptySurface = raster(1200, 1600, { record: true });
    const emptyRes = renderChronicleTapestry({
        dateKey: '2026-11-25',
        summary: summarizeDay([]),
        events: [],
        coverage: emptyHex,
        ctx: emptySurface.ctx,
    });
    assert.equal(emptyRes.stats.hours, 0);
    const sunBand = TAPESTRY_BANDS.sunArc;
    const sunRectsEmpty = emptySurface.ops.filter(
        op => op[0] === 'fillRect' && op[2] === sunBand.y + 4 && op[4] === sunBand.height - 8,
    );
    assert.equal(sunRectsEmpty.length, 24);
    assert.ok(sunRectsEmpty.every(op => op[5] === '#32261c'), 'all 24 columns stay bare linen warp for empty hex mask');

    // Sun-arc paints sky ONLY on hour 0 for hour0Hex, and bare linen on hours 1..23.
    const oneHourSurface = raster(1200, 1600, { record: true });
    renderChronicleTapestry({
        dateKey: '2026-11-25',
        summary: summarizeDay([]),
        events: [],
        coverage: hour0Hex,
        ctx: oneHourSurface.ctx,
    });
    const sunRectsOne = oneHourSurface.ops.filter(
        op => op[0] === 'fillRect' && op[2] === sunBand.y + 4 && op[4] === sunBand.height - 8,
    );
    assert.notEqual(sunRectsOne[0][5], '#32261c', 'hour 0 renders sky color when covered');
    assert.ok(sunRectsOne.slice(1).every(op => op[5] === '#32261c'), 'hours 1..23 remain bare linen warp');
});

// ── Finding 4: Historical Tapestry villager isolation ────────────────────────

test('W4-Fix-C (P1): Historical Tapestry never attributes today live villagers to an empty or past day', async (t) => {
    installFolioGlobals(t, {
        window: Object.assign(new EventTarget(), {
            location: { origin: 'http://fixture.invalid' },
            __claudeVillePerf: {},
        }),
        document: Object.assign(new EventTarget(), { getElementById: () => null }),
    });
    const { buildTapestryCast } = await import('../../claudeville/src/presentation/TapestryExport.js');

    const liveSprites = new Map(
        Array.from({ length: 37 }, (_, i) => [
            `live-${i}`,
            {
                agent: { id: `live-${i}`, name: `LiveAgent${i}`, provider: 'claude' },
                _poseCell: { canvas: { width: 64, height: 64, tag: `pose-${i}` } },
            },
        ]),
    );

    // 1. Empty historical day -> cast MUST be empty even with 37 live agents today.
    const emptyPastCast = buildTapestryCast({
        dateKey: '2026-11-25',
        todayKey: '2026-11-26',
        events: [],
        summary: summarizeDay([]),
        agentSprites: liveSprites,
    });
    assert.deepEqual(emptyPastCast, []);

    // 2. Non-empty historical day -> cast strictly matches that day's recorded agents.
    const pastEvents = [
        { kind: 'commit', ts: new Date(2026, 10, 25, 10, 0).getTime(), agentId: 'hist-ada', agentName: 'Ada', provider: 'claude' },
        { kind: 'push', ts: new Date(2026, 10, 25, 11, 0).getTime(), agentId: 'hist-bram', agentName: 'Bram', provider: 'codex' },
    ];
    const pastCast = buildTapestryCast({
        dateKey: '2026-11-25',
        todayKey: '2026-11-26',
        events: pastEvents,
        summary: summarizeDay(pastEvents),
        agentSprites: liveSprites,
    });
    assert.equal(pastCast.length, 2);
    assert.ok(pastCast.every(entry => !entry.canvas), 'historical agents not live today never steal unrelated live sprite poses');

    // 3. Today with recorded events -> filters live sprite busts strictly to recorded agents.
    const todayEvents = [
        { kind: 'arrived', ts: new Date(2026, 10, 26, 9, 0).getTime(), agentId: 'live-0', agentName: 'LiveAgent0', provider: 'claude' },
        { kind: 'commit', ts: new Date(2026, 10, 26, 9, 30).getTime(), agentId: 'live-3', agentName: 'LiveAgent3', provider: 'claude' },
    ];
    const todayFilteredCast = buildTapestryCast({
        dateKey: '2026-11-26',
        todayKey: '2026-11-26',
        events: todayEvents,
        summary: summarizeDay(todayEvents),
        agentSprites: liveSprites,
    });
    assert.equal(todayFilteredCast.length, 2);
    assert.equal(todayFilteredCast[0].canvas.tag, 'pose-0');
    assert.equal(todayFilteredCast[1].canvas.tag, 'pose-3');

    // 4. Today with no recorded events yet -> allows today's live sprite busts.
    const todayLiveCast = buildTapestryCast({
        dateKey: '2026-11-26',
        todayKey: '2026-11-26',
        events: [],
        summary: null,
        agentSprites: liveSprites,
    });
    assert.equal(todayLiveCast.length, 37);

    // 5. extractTapestryStats & renderChronicleTapestry NEVER inflate villagers from stray cast.
    const strayCast = [...liveSprites.values()].map(s => s._poseCell);
    assert.equal(extractTapestryStats({ summary: summarizeDay([]), events: [], cast: strayCast }).villagers, 0);
    assert.equal(extractTapestryStats({ summary: { villagers: 0 }, cast: strayCast }).villagers, 0);
    assert.equal(extractTapestryStats({ events: [], cast: strayCast }).villagers, 0);
    assert.equal(extractTapestryStats({ roster: [], cast: strayCast }).villagers, 0);

    const surface = raster(1200, 1600, { record: true });
    const rendered = renderChronicleTapestry({
        dateKey: '2026-11-25',
        summary: summarizeDay([]),
        events: [],
        cast: strayCast,
        coverage: EMPTY_COVERAGE_MASK,
        ctx: surface.ctx,
    });
    assert.equal(rendered.stats.villagers, 0);
    assert.equal(rendered.stats.hours, 0);
    const castDraws = surface.ops.filter(
        op => op[0] === 'drawImage' && op[7] >= TAPESTRY_BANDS.cast.y,
    );
    assert.equal(castDraws.length, 0, 'empty historical day draws zero cast busts');
});

// ── Finding 5 & 6: Dashboard LAST 5 MIN fit + LOCATE IN WORLD pixel chevron ──

test('W4-Fix-C (P1/P2): Dashboard LAST 5 MIN column removes letter-spacing and LOCATE IN WORLD renders pixel-art SVG chevron', async (t) => {
    const dashCss = await readFile(dashboardCssUrl, 'utf8');
    assert.match(dashCss, /\.dashboard__col--tape\s*\{[^}]*letter-spacing:\s*0\s*;/);
    assert.match(dashCss, /\.dash-card__call-locate-glyph\s*\{[^}]*display:\s*none\s*;/);
    assert.match(dashCss, /\.dash-card__call-locate-arrow\s*\{[^}]*shape-rendering:\s*crispEdges\s*;/);

    const gridEl = new MiniElement('div');
    let dash;
    installFolioGlobals(t, {
        Node: MiniElement,
        window: new EventTarget(),
        document: Object.assign(new EventTarget(), {
            body: new MiniElement('body'),
            activeElement: null,
            getElementById: (id) => (id === 'dashboardGrid' ? gridEl : null),
            createElement: (tag) => new MiniElement(tag),
            createElementNS: (_ns, tag) => new MiniElement(tag),
            createTextNode: (textContent) => ({ nodeType: 3, textContent, remove() {} }),
        }),
    }, () => dash?.destroy());
    dash = new DashboardRenderer({ agents: new Map() });

    const card = new MiniElement('div');
    card.dataset.agentId = 'a1';
    const selectBtn = new MiniElement('button');
    card.appendChild(selectBtn);
    card._elements = { select: selectBtn, call: null };
    const refs = dash._ensureCallBlock(card);

    assert.equal(refs.locate.textContent, 'LOCATE IN WORLD ▸');
    const hiddenGlyph = refs.locate.querySelector('.dash-card__call-locate-glyph');
    assert.ok(hiddenGlyph);
    assert.equal(hiddenGlyph.getAttribute('aria-hidden'), 'true');
    const svgArrow = refs.locate.querySelector('.dash-card__call-locate-arrow');
    assert.ok(svgArrow, 'LOCATE IN WORLD includes crisp pixel-art inline SVG chevron');
    assert.equal(svgArrow.tagName, 'SVG');
    assert.equal(svgArrow.getAttribute('aria-hidden'), 'true');
    assert.equal(svgArrow.getAttribute('shape-rendering'), 'crispEdges');
    assert.ok(svgArrow.querySelector('path'), 'SVG chevron carries pixel triangle path');
});

// ── Finding 7: 24h Project Hours Strip full 24-cell baseline rule ────────────

test('W4-Fix-C (P2): 24h Hours Strip paints subtle 1 px bottom baseline across all 24 cells while keeping uncovered interiors blank', () => {
    const dayStart = new Date(2026, 10, 26, 9, 15, 0).getTime();
    const ledger = new ProjectHoursLedger({ now: () => dayStart });
    ledger.observeAgent('/repo/cv', { id: 'a1', currentTool: 'Edit', currentToolInput: 'a.js' }, dayStart);
    const hours = ledger.hoursFor('/repo/cv', dayStart + 1_000);

    const { px, ctx } = raster(HOURS_STRIP_WIDTH, HOURS_STRIP_HEIGHT, { record: true });
    const canvas = { width: HOURS_STRIP_WIDTH, height: HOURS_STRIP_HEIGHT, getContext: () => ctx };
    paintHoursStripCanvas(canvas, hours);

    // Every one of the 24 cells gets a 1 px bottom baseline rule on row 7.
    for (let h = 0; h < HOURS_PER_DAY; h++) {
        const x = h * HOUR_CELL_PITCH;
        const expectedBottom = h === 9 ? TAPE_INK.hoursCovered : TAPE_INK.hoursRail;
        for (let col = x; col < x + HOUR_CELL_W; col++) {
            assert.equal(px[HOUR_CELL_H - 1][col], expectedBottom, `hour ${h} bottom baseline at col ${col}`);
        }
        // Uncovered hours keep rows 0..6 completely blank linen (zero false activity).
        if (h !== 9) {
            for (let row = 0; row < HOUR_CELL_H - 1; row++) {
                for (let col = x; col < x + HOUR_CELL_W; col++) {
                    assert.equal(px[row][col], null, `uncovered hour ${h} interior row ${row} stays blank`);
                }
            }
        }
    }

    // Legacy 2-arg paintHoursStrip(ctx, hours) remains compatible with strict blank uncovered cells.
    const legacy = raster(HOURS_STRIP_WIDTH, HOURS_STRIP_HEIGHT, { record: true });
    paintHoursStrip(legacy.ctx, hours);
    assert.equal(legacy.px[HOUR_CELL_H - 1][8 * HOUR_CELL_PITCH], null);
    assert.equal(legacy.px[HOUR_CELL_H - 1][9 * HOUR_CELL_PITCH], TAPE_INK.baseline);
});

// ── Finding 8: Sun-arc 1:1 width & Postcard Studio hint line-height ──────────

test('W4-Fix-C (P2): Sun-arc canvas stays 1:1 with CSS width (648 px) and Postcard Studio hint has 14 px line-height', async (t) => {
    assert.equal(SUN_ARC_DEFAULT_WIDTH, 648);
    assert.equal(sunArcBackingWidth(656), 648, 'desktop 656 container snaps to 648 (24 x 27)');
    assert.equal(sunArcBackingWidth(648), 648);
    assert.equal(sunArcBackingWidth(350), 336, 'narrow container snaps to multiple of 24');
    assert.equal(sunArcBackingWidth(0), 648, 'unmounted 0 width falls back to 648');

    const { doc } = buildActivityPanelShell();
    installFolioGlobals(t, { Node: MiniElement, document: doc });

    const contentEl = new MiniElement('div');
    const panel = new ChroniclePanel({
        modal: { contentEl, isRequestCurrent: () => true },
        chronicleLog: { retentionDays: 14 },
    });
    const nodes = panel._render([], summarizeDay([]), {
        dateKey: '2026-11-26',
        coverage: EMPTY_COVERAGE_MASK,
    });
    contentEl.replaceChildren(...nodes);
    const canvas = contentEl.querySelector('.chronicle__sun-arc-canvas');
    assert.ok(canvas);
    assert.equal(canvas.width, 648);
    assert.equal(canvas.height, SUN_ARC_HEIGHT);
    assert.equal(canvas.style.width, '648px', 'inline CSS width matches backing width 1:1');

    const modalCss = await readFile(modalCssUrl, 'utf8');
    assert.match(modalCss, /\.chronicle__sun-arc-canvas\s*\{[^}]*box-sizing:\s*content-box\s*;[^}]*width:\s*648px\s*;[^}]*height:\s*36px\s*;/s);
    assert.match(modalCss, /\.postcard-studio__hint\s*\{[^}]*font:\s*var\(--fs-label\)\/14px\s+var\(--font-display\)\s*;/s);
});

function livePanel(t) {
    const { doc } = buildActivityPanelShell();
    let panel;
    installFolioGlobals(t, {
        Node: MiniElement, Image: class {}, window: new EventTarget(), document: doc,
    }, () => panel?.destroy());
    const agent = {
        id: 'villager', name: 'Oak', provider: 'claude', status: 'working', turnState: 'working',
        turnStartedAt: Date.now() - 1000,
        appearance: { pants: '#3b4252', shirt: '#5e81ac', skin: '#e8c4a0', hair: '#4c3a2d' },
    };
    const world = { agents: new Map([[agent.id, agent]]) };
    panel = new ActivityPanel({ world, toast: { show() {} } });
    panel.show(agent);
    return { panel, agent, doc, world };
}

test('ActivityPanel opens and keeps tab and pin changes when the storage getter throws', t => {
    const previous = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
    Object.defineProperty(globalThis, 'localStorage', {
        configurable: true,
        get() { throw new DOMException('Storage denied', 'SecurityError'); },
    });
    t.after(() => {
        if (previous) Object.defineProperty(globalThis, 'localStorage', previous);
        else delete globalThis.localStorage;
    });
    const { panel, agent } = livePanel(t);
    assert.equal(panel._activeTab, 'live');
    assert.equal(panel._pinned.size, 0);
    panel.setActiveTab('work');
    panel._togglePinnedAgent(agent);
    assert.equal(panel._activeTab, 'work');
    assert.ok(panel._pinned.has(agent.id));
});

test('a departed answer survives mode changes and is revalidated when work resumes', t => {
    const { panel, agent } = livePanel(t);
    agent.turnState = 'awaiting_input';
    panel._setClosedTurnDetail({ finalMessage: { text: 'Finished the map' } });
    Object.assign(agent, { isDeparted: true, lastSessionActivity: Date.now() });
    panel._onAgentUpdated(agent);
    panel._onModeChanged('dashboard');
    panel._onModeChanged('character');
    assert.equal(panel._finalMessageTextEl.textContent, 'Finished the map');
    assert.equal(panel._finalMessageSectionEl.style.display, '');
    Object.assign(agent, { isDeparted: false, turnState: 'working' });
    panel._onAgentUpdated(agent);
    assert.equal(panel._finalMessageTextEl.textContent, '');
    assert.equal(panel._finalMessageSectionEl.style.display, 'none');
});

test('the live panel ingests narration and rejects a late answer from another turn', async t => {
    const { panel, agent } = livePanel(t);
    agent.dialogue = { text: 'Checking the map', observedAt: Date.now(), actionId: 'map' };
    panel._onAgentUpdated(agent);
    panel._onAgentUpdated(agent);
    assert.equal(panel._narrationEntries.length, 1);
    assert.match(panel._narrationBodyEl.textContent, /Checking the map/);
    agent.turnState = 'awaiting_input';
    const answer = { finalMessage: { text: 'First' } };
    panel._setClosedTurnDetail(answer);
    assert.equal(panel._finalMessageTextEl.textContent, 'First');
    let resolve;
    t.mock.method(sessionDetailsService, 'fetchSessionDetail', () => new Promise(done => { resolve = done; }));
    const request = panel._fetchDetail();
    agent.turnStartedAt += 2000;
    panel._onAgentUpdated(agent);
    assert.equal(panel._finalMessageSectionEl.style.display, 'none');
    resolve(answer);
    await request;
    assert.equal(panel._finalMessageTextEl.textContent, '');
    const cached = panel._fetchDetail();
    resolve(answer);
    await cached;
    assert.equal(panel._finalMessageTextEl.textContent, '', 'a cache hit cannot reassign an old answer');
    panel._setClosedTurnDetail({ finalMessage: { text: 'Second' } });
    assert.equal(panel._finalMessageTextEl.textContent, 'Second');
});

test('hidden pins pause, departed records stay frozen through mode switches, and a returning agent resumes', async t => {
    const { panel, agent, doc, world } = livePanel(t);
    const pins = t.mock.method(sessionDetailsService, 'fetchSessionDetailsBatch', async () => new Map());
    const fetch = t.mock.method(panel, '_fetchDetail', async () => {});
    panel._pinned.add(agent.id);
    await panel._fetchPinnedDetails();
    assert.equal(pins.mock.callCount(), 0);
    doc.hidden = false;
    panel._syncPollingForVisibility();
    assert.equal(pins.mock.callCount(), 1);
    Object.assign(agent, { status: 'waiting_on_user', turnState: 'tool_pending', waitReason: 'permission',
        awaitingSince: Date.now(), pendingTool: 'Bash' });
    panel._onAgentUpdated(agent);
    assert.equal(panel._callCardEl.hidden, false);
    assert.equal(typeof panel._callAgeUnsubscribe, 'function');
    assert.ok(panel._causalWaterfallElapsedUnsubscribers.length);
    agent.isDeparted = true;
    panel._onAgentUpdated(agent);
    assert.equal(panel._pollTimer, null);
    assert.equal(panel._callCardEl.hidden, true);
    assert.equal(panel._callAgeUnsubscribe, null);
    assert.equal(panel._causalWaterfallElapsedUnsubscribers.length, 0);
    agent.isDeparted = false;
    panel._onAgentUpdated(agent);
    assert.ok(panel._pollTimer);
    assert.equal(panel._heldDepartedId, null);

    world.agents.delete(agent.id);
    panel._onAgentRemoved(agent);
    fetch.mock.resetCalls();
    panel._onModeChanged('dashboard');
    panel._onModeChanged('character');
    panel._syncPollingForVisibility();
    assert.equal(fetch.mock.callCount(), 0);
    assert.equal(panel._callCardEl.hidden, true);
    assert.equal(panel._callAgeUnsubscribe, null);
    assert.equal(panel._causalWaterfallElapsedUnsubscribers.length, 0);
    const resumed = { ...agent, status: 'working', waitReason: null };
    world.agents.set(agent.id, resumed);
    panel._onAgentRoster(resumed);
    assert.equal(panel.currentAgent, resumed);
    assert.equal(panel._heldDepartedId, null);
    assert.equal(fetch.mock.callCount(), 1);
    assert.ok(panel._pollTimer);
    panel._onModeChanged('dashboard');
    assert.equal(panel._elapsedUnsubscribe, null);
    assert.equal(panel._causalWaterfallElapsedUnsubscribers.length, 0);

    // A new selection after deselecting an absent record starts live.
    panel._onAgentRemoved(resumed);
    panel._onAgentDeselected();
    panel._onAgentSelected(resumed);
    panel._onModeChanged('character');
    assert.equal(panel._heldDepartedId, null);
    assert.ok(panel._pollTimer);
});

test('advancing a plan opens the next phase and respects manual toggles between advances', t => {
    const { panel, agent } = livePanel(t);
    agent.todos = [{ subject: 'Read', phase: 'First' }, { subject: 'Edit', phase: 'Second' }];
    const phases = () => {
        panel._updatePromptPlan(agent);
        return panel._promptPlanBodyEl.querySelectorAll('details');
    };
    assert.deepEqual(phases().map(row => row.open), [true, false]);
    agent.todos[0].status = 'completed';
    const advanced = phases();
    assert.deepEqual(advanced.map(row => row.open), [false, true]);
    advanced[0].open = true;
    advanced[1].open = false;
    assert.deepEqual(phases().map(row => row.open), [true, false]);
});

test('polling keeps focus and open state inside earlier tools, messages and plan phases', t => {
    const { panel, agent, doc } = livePanel(t);
    for (const [count, render, container] of [
        [PANEL_TOOL_VISIBLE, rows => panel._renderToolHistory(rows), panel.dom.panelToolHistory],
        [PANEL_MESSAGE_VISIBLE, rows => panel._renderMessages(rows), panel.dom.panelMessages],
    ]) {
        const rows = Array.from({ length: count + 2 }, (_, i) => ({
            ts: i + 1, tool: 'Read', detail: 'file-' + i, role: 'user', text: 'message-' + i,
        }));
        render(rows);
        const more = container.children.at(-1);
        const nested = more.querySelector('details');
        more.open = nested.open = true;
        nested.querySelector('summary').focus();
        render([...rows, { ...rows[0], ts: 100 }]);
        assert.equal(container.children.at(-1).open, true);
        assert.ok(container.contains(nested));
        assert.equal(nested.open, true);
        assert.equal(doc.activeElement, nested.querySelector('summary'));
        rows[1].detail = rows[1].text = 'updated';
        render(rows);
        const updated = container.children.at(-1).querySelector('details');
        assert.equal(updated.open, true);
        assert.equal(doc.activeElement, updated.querySelector('summary'));
    }
    agent.todos = [{ subject: 'Read', phase: 'First' }, { subject: 'Edit', phase: 'Second' }];
    panel._updatePromptPlan(agent);
    const phases = panel._promptPlanBodyEl.querySelectorAll('details');
    phases[0].open = false;
    phases[1].open = true;
    phases[1].querySelector('summary').focus();
    agent.todos[1].status = 'completed';
    panel._updatePromptPlan(agent);
    const updated = panel._promptPlanBodyEl.querySelectorAll('details');
    assert.deepEqual(updated.map(phase => phase.open), [false, true]);
    assert.equal(doc.activeElement, updated[1].querySelector('summary'));
});
