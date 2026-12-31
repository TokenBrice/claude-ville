import assert from 'node:assert/strict';
import test from 'node:test';

import { FolioLayoutElement, installFolioGlobals, raster } from './support/dashboard-folio-dom.mjs';
import { Agent } from '../../claudeville/src/domain/entities/Agent.js';
import { World } from '../../claudeville/src/domain/entities/World.js';
import { AgentStatus } from '../../claudeville/src/domain/value-objects/AgentStatus.js';
import {
    applyEnvoyLivery,
    applyPaletteSwap,
    shiftEnvoyLiveryRgb,
    srgbToOklab,
} from '../../claudeville/src/domain/utils/PaletteSwap.js';
import {
    paletteIdentity,
    writePaletteRow,
} from '../../claudeville/src/presentation/character-mode/AgentLayerRecords.js';
import {
    ENVOY_LANTERN_COLOR,
    LANTERN_COLOR,
    carriedLanternStamp,
} from '../../claudeville/src/presentation/character-mode/CarriedLantern.js';
import {
    groundMarkDepth,
    groundRingPlan,
    portalCompassStamp,
    releaseGroundMarkCaches,
    resolveGroundMarks,
} from '../../claudeville/src/presentation/character-mode/AgentGroundMarks.js';
import { AgentSprite } from '../../claudeville/src/presentation/character-mode/AgentSprite.js';
import { villagerHoverLine } from '../../claudeville/src/presentation/shared/WorldHoverPlate.js';
import { AgentSearchIndex } from '../../claudeville/src/presentation/shared/SearchIndex.js';
import { TopBar } from '../../claudeville/src/presentation/shared/TopBar.js';
import { VillagePhase } from '../../claudeville/src/application/VillageState.js';
import { Sidebar, sidebarListRowKey } from '../../claudeville/src/presentation/shared/Sidebar.js';
import { DashboardRenderer } from '../../claudeville/src/presentation/dashboard-mode/DashboardRenderer.js';

class TestElement extends FolioLayoutElement {
    prepend(...nodes) {
        for (let i = nodes.length - 1; i >= 0; i--) {
            const n = nodes[i];
            if (typeof n === 'string') {
                this.insertBefore({ nodeType: 3, textContent: n, nodeValue: n, parentNode: this, remove() {} }, this.firstChild);
            } else if (n) {
                this.insertBefore(n, this.firstChild);
            }
        }
    }
    getContext() {
        return raster(64, 64).ctx;
    }
    scrollIntoView() {}
    set innerHTML(html) {
        this.replaceChildren();
        const stack = [this];
        const tokenRe = /<(\/)?([a-z0-9-]+)([^>]*)>|([^<]+)/gi;
        let match;
        while ((match = tokenRe.exec(String(html || '')))) {
            const [, closing, tag, attrs = '', text] = match;
            const parent = stack[stack.length - 1];
            if (text !== undefined) {
                if (text.trim()) parent.appendChild({ nodeType: 3, textContent: text, nodeValue: text, parentNode: parent, remove() {} });
                continue;
            }
            if (closing) {
                if (stack.length > 1) stack.pop();
                continue;
            }
            const node = new TestElement(tag);
            const attrRe = /([a-z0-9_-]+)(?:="([^"]*)")?/gi;
            let am;
            while ((am = attrRe.exec(attrs))) {
                const [, k, v = ''] = am;
                if (k === 'class') node.className = v;
                else if (k === 'id') node.id = v;
                else if (k === 'hidden') node.hidden = true;
                else if (k === 'style') {
                    for (const part of v.split(';')) {
                        const [pk, pv] = part.split(':').map(s => s?.trim());
                        if (pk && pv !== undefined) node.style[pk] = pv;
                    }
                } else if (k.startsWith('data-')) {
                    node.dataset[k.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase())] = v;
                    node.setAttribute(k, v);
                } else {
                    node.setAttribute(k, v);
                }
            }
            parent.appendChild(node);
            if (!/\/\s*$/.test(attrs) && !/^(img|input|br|hr)$/i.test(tag)) stack.push(node);
        }
    }
}

function stubCanvasDocument(t) {
    const hadDocument = 'document' in globalThis;
    const realDocument = globalThis.document;
    globalThis.document = {
        createElement() {
            const fills = [];
            let lastImage = null;
            return {
                width: 0,
                height: 0,
                fills,
                get lastImage() { return lastImage; },
                getContext() {
                    return {
                        imageSmoothingEnabled: true,
                        fillStyle: '',
                        fillRect(x, y, w, h) {
                            fills.push({ x, y, w, h, fillStyle: this.fillStyle });
                        },
                        createImageData(w, h) {
                            return { width: w, height: h, data: new Uint8ClampedArray(w * h * 4) };
                        },
                        putImageData(img) {
                            lastImage = img;
                        },
                    };
                },
            };
        },
    };
    t.after(() => {
        releaseGroundMarkCaches();
        if (hadDocument) globalThis.document = realDocument;
        else delete globalThis.document;
    });
}

function makeAgent(overrides = {}) {
    return new Agent({
        id: 'agent-1',
        name: 'Kael',
        provider: 'claude',
        model: 'claude-sonnet-4-5',
        status: AgentStatus.WORKING,
        projectPath: '/home/user/repo',
        ...overrides,
    });
}

function makeRemoteAgent(overrides = {}) {
    return makeAgent({
        id: 'peer:mac:s1',
        name: 'Lyra',
        projectPath: '/Users/alice/repo',
        host: { id: 'mac', label: 'Mac', remote: true },
        ...overrides,
    });
}

// ─── 1. Northern Envoy Livery (Always) + Night Moon Lantern & Portal Compass ─

test('Northern Envoy Livery shifts robes to frost-silver/glacier-blue while keeping ink, skin, and gold intact', () => {
    // Dark outline ink stays untouched.
    assert.deepEqual(shiftEnvoyLiveryRgb([20, 14, 10]), [20, 14, 10]);
    // Warm natural skin stays untouched.
    assert.deepEqual(shiftEnvoyLiveryRgb([224, 178, 144]), [224, 178, 144]);
    // Gilded gold crown/clasp stays untouched.
    assert.deepEqual(shiftEnvoyLiveryRgb([235, 183, 84]), [235, 183, 84]);

    // Saturated robes (violet Sonnet, crimson Mythos, olive Haiku) shift cool (b > r, blue OKLab b < 0).
    for (const robe of [[124, 72, 168], [164, 58, 52], [96, 128, 72]]) {
        const shifted = shiftEnvoyLiveryRgb(robe);
        assert.ok(shifted[2] > shifted[0], `shifted robe ${robe} -> ${shifted} leans glacier-blue`);
        const [, , labB] = srgbToOklab(...shifted);
        assert.ok(labB < -0.015, `shifted robe ${robe} sits in cool blue OKLab quadrant (b=${labB})`);
    }

    // Batch RGBA transform skips transparent pixels and preserves skin/outline.
    const rgba = new Uint8ClampedArray([
        0, 0, 0, 0,             // transparent
        20, 14, 10, 255,        // outline
        224, 178, 144, 255,     // skin
        164, 58, 52, 255,       // crimson cloak
    ]);
    applyEnvoyLivery(rgba);
    assert.deepEqual([...rgba.slice(0, 4)], [0, 0, 0, 0]);
    assert.deepEqual([...rgba.slice(4, 8)], [20, 14, 10, 255]);
    assert.deepEqual([...rgba.slice(8, 12)], [224, 178, 144, 255]);
    assert.ok(rgba[14] > rgba[12], 'crimson cloak shifts to cool glacier-blue');

    // applyPaletteSwap with { envoy: true } preserves explicit team trim sashes.
    const teamRgba = new Uint8ClampedArray([
        164, 58, 52, 255,   // garment
        180, 90, 60, 255,   // trim matching trimSource
    ]);
    applyPaletteSwap(
        teamRgba,
        0,
        { robe: [], trim: [[180, 90, 60]], targetTrim: [60, 200, 110] },
        { envoy: true },
    );
    assert.ok(teamRgba[2] > teamRgba[0], 'garment receives Northern Envoy Livery');
    assert.deepEqual([...teamRgba.slice(4, 8)], [60, 200, 110, 255], 'explicit team trim sash survives envoy livery');

    // AgentLayerRecords paletteIdentity & writePaletteRow separate local vs envoy LUT rows.
    const localId = paletteIdentity('agent.claude.sonnet', 0, null, ['#d4984e']);
    const envoyId = paletteIdentity('agent.claude.sonnet', 0, null, ['#d4984e'], { envoy: true });
    assert.equal(localId.envoy, false);
    assert.equal(envoyId.envoy, true);
    assert.notEqual(localId.key, envoyId.key);
    assert.equal(envoyId.trim, null, 'solo envoy keeps natural silver-blue trim instead of provider trim ramp');

    const localRow = new Uint8Array(256);
    const envoyRow = new Uint8Array(256);
    writePaletteRow(localRow, localId);
    writePaletteRow(envoyRow, envoyId);
    assert.equal(envoyRow[7], 254, 'envoy robe LUT slot sets alpha 254 so emissives inherit envoy hue');
    assert.ok(envoyRow[6] > envoyRow[4], 'envoy LUT robe slot shifts cool blue');
    assert.notDeepEqual([...envoyRow.slice(4, 7)], [...localRow.slice(4, 7)]);
});

test('Night-only moon-silver lantern and 4-point Portal compass activate for remote agents at night only', (t) => {
    stubCanvasDocument(t);

    assert.notEqual(ENVOY_LANTERN_COLOR, LANTERN_COLOR);
    const warmLantern = carriedLanternStamp('warm');
    const moonLantern = carriedLanternStamp('moon');
    assert.ok(warmLantern && moonLantern);
    assert.notEqual(warmLantern, moonLantern);
    assert.equal(warmLantern.__cvGroundKey, 'carried-lantern:7');
    assert.equal(moonLantern.__cvGroundKey, 'carried-lantern:moon:7');
    assert.ok(moonLantern.__cvEmissive, 'moon lantern builds matching emissive companion');
    assert.equal(carriedLanternStamp('moon'), moonLantern, 'caches moon lantern stamp');

    // Portal compass stamp geometry, caching, and ground ring planning.
    const compassA = portalCompassStamp(28);
    const compassB = portalCompassStamp(28);
    assert.equal(compassA, compassB, 'caches portal compass stamp by width');
    assert.equal(compassA.__cvGroundKey, 'portal-compass|28');
    assert.equal(compassA.width, 34);
    assert.ok(compassA.lastImage.data.some((v, idx) => idx % 4 === 3 && v > 0), 'compass paints visible texels');

    assert.equal(
        groundRingPlan({ status: AgentStatus.IDLE, portalNight: false }).some(r => r.kind === 'portal'),
        false,
        'no portal compass during day',
    );
    assert.deepEqual(
        groundRingPlan({ status: AgentStatus.IDLE, portalNight: true }).map(r => r.kind),
        ['portal'],
        'idle remote villager carries portal compass at night',
    );
    assert.deepEqual(
        groundRingPlan({ status: AgentStatus.WORKING, portalNight: true }).map(r => r.kind),
        ['portal', 'working'],
        'portal compass sits cleanly inside routine status arc at night',
    );
    assert.ok(
        groundMarkDepth({ contentWidth: 28, status: AgentStatus.IDLE, portalNight: true })
        > groundMarkDepth({ contentWidth: 28, status: AgentStatus.IDLE, portalNight: false }),
        'groundMarkDepth accounts for underfoot portal compass at night',
    );

    // Memo invalidates cleanly on day <-> night transitions.
    const memo = {};
    const owner = { moving: false };
    const dayMarks = resolveGroundMarks({ x: 100, y: 200, contentWidth: 28, status: AgentStatus.IDLE, portalNight: false, memo, owner });
    owner._groundMarks = dayMarks;
    assert.equal(dayMarks.some(m => m.kind === 'portal'), false);
    const nightMarks = resolveGroundMarks({ x: 100, y: 200, contentWidth: 28, status: AgentStatus.IDLE, portalNight: true, memo, owner });
    assert.equal(nightMarks.some(m => m.kind === 'portal'), true);

    // AgentSprite profile, moon lantern selection, night compass gate, and impostor crest.
    const frameGeometry = {
        dx: 100,
        dy: 200,
        bounds: { minX: 24, maxX: 60, minY: 18, maxY: 72 },
    };
    const remoteSprite = new AgentSprite(makeRemoteAgent(), { deferInitialTarget: true });
    remoteSprite.compositor = { assets: { getEntry: () => null } };
    assert.equal(remoteSprite._resolveDrawProfile().envoy, true, 'remote sprite draw profile sets envoy=true');
    assert.match(remoteSprite._resolveDrawProfile().profileKey, /\|envoy$/);

    // Day: no portal compass, no lantern.
    remoteSprite.setLightingState({ ambientLight: 1.0 });
    remoteSprite.lanternCarried = false;
    remoteSprite._layoutGroundMarks(28);
    assert.equal(remoteSprite._portalNightGroundMark, false, 'daytime remote sprite has no portal compass');
    assert.equal(remoteSprite._groundMarks.some(m => m.kind === 'portal'), false);

    // Night: moon-silver lantern + underfoot portal compass.
    remoteSprite.setLightingState({ ambientLight: 0.1 });
    remoteSprite.lanternCarried = true;
    remoteSprite._layoutLanternMark(frameGeometry);
    remoteSprite._layoutGroundMarks(28);
    assert.equal(remoteSprite._lanternMark?.stamp.__cvGroundKey, 'carried-lantern:moon:7');
    assert.equal(remoteSprite._portalNightGroundMark, true, 'night remote sprite activates portal compass');
    assert.equal(remoteSprite._groundMarks.some(m => m.kind === 'portal'), true);
    assert.equal(remoteSprite._impostorStampArgs().remote, true, 'impostor key marks remote agent');

    // Local agent stays warm amber at night with zero envoy livery or portal compass.
    const localSprite = new AgentSprite(makeAgent(), { deferInitialTarget: true });
    localSprite.compositor = { assets: { getEntry: () => null } };
    assert.equal(localSprite._resolveDrawProfile().envoy, false);
    localSprite.setLightingState({ ambientLight: 0.1 });
    localSprite.lanternCarried = true;
    localSprite._layoutLanternMark(frameGeometry);
    localSprite._layoutGroundMarks(28);
    assert.equal(localSprite._lanternMark?.stamp.__cvGroundKey, 'carried-lantern:7');
    assert.equal(localSprite._portalNightGroundMark, false);
    assert.equal(localSprite._groundMarks.some(m => m.kind === 'portal'), false);
    assert.equal(localSprite._impostorStampArgs().remote, false, 'impostor key leaves local agent unmarked');
});

// ─── 2. WorldHoverPlate & SearchIndex ────────────────────────────────────────

test('WorldHoverPlate appends host label for remote agents and leaves local unchanged', () => {
    const now = Date.now();
    const local = makeAgent({ currentTool: 'Edit' });
    Object.defineProperty(local, 'statusSince', { value: now - 3 * 60_000, configurable: true });
    assert.equal(villagerHoverLine(local, { buildingType: 'forge', now }), 'Kael · Forge · Edit · 3m');

    const remote = makeRemoteAgent({ currentTool: 'Edit' });
    Object.defineProperty(remote, 'statusSince', { value: now - 3 * 60_000, configurable: true });
    assert.equal(villagerHoverLine(remote, { buildingType: 'forge', now }), 'Lyra · Mac · Forge · Edit · 3m');
});

test('AgentSearchIndex indexes remote host label, id, and "remote"', () => {
    const index = new AgentSearchIndex();
    const local = makeAgent({ id: 'local-1', name: 'Kael' });
    const remote = makeRemoteAgent({ id: 'peer:mac:1', name: 'Lyra' });
    index.upsert(local);
    index.upsert(remote);

    const byLabel = index.search('mac', [local.id, remote.id]);
    assert.deepEqual(byLabel.map(m => m.agentId), [remote.id]);

    const byKeyword = index.search('remote', [local.id, remote.id]);
    assert.deepEqual(byKeyword.map(m => m.agentId), [remote.id]);
});

// ─── 3. TopBar macro remote count chip ───────────────────────────────────────

test('TopBar renders macro remote host chip only when remote agents exist and frames on click', (t) => {
    const elements = new Map();
    const statusRow = new TestElement('div');
    statusRow.className = 'topbar__status';

    const makeSeg = (id) => {
        const seg = new TestElement('span');
        seg.className = 'topbar__seg';
        const num = new TestElement('span');
        num.id = id;
        seg.append(num);
        statusRow.append(seg);
        elements.set(id, num);
        return num;
    };
    const badgeYourMove = makeSeg('badgeYourMove');
    const badgeWorking = makeSeg('badgeWorking');
    const badgeIdle = makeSeg('badgeIdle');
    const badgeWaiting = makeSeg('badgeWaiting');

    let bar;
    installFolioGlobals(t, {
        Node: TestElement,
        window: new EventTarget(),
        document: Object.assign(new EventTarget(), {
            hidden: false,
            body: new TestElement('body'),
            documentElement: new TestElement('html'),
            activeElement: null,
            getElementById: id => elements.get(id) || null,
            querySelector: sel => (sel === '.topbar__status' ? statusRow : null),
            createElement: tag => new TestElement(tag),
            createElementNS: (_ns, tag) => new TestElement(tag),
            createTextNode: textContent => ({ nodeType: 3, textContent, remove() {} }),
        }),
    }, () => bar?.destroy());

    const world = new World();
    world.addAgent(makeAgent({ id: 'local-1', name: 'Kael' }));

    let frameClicks = 0;
    bar = new TopBar(world, { frameRemote: () => { frameClicks += 1; } });
    bar._villageState = { ...bar._villageState, phase: VillagePhase.READY_LIVE };
    bar.render();
    bar._renderCountTips();

    const remoteBtn = bar.els.remoteHost;
    assert.ok(remoteBtn, 'TopBar creates remote host macro chip');
    assert.equal(remoteBtn.id, 'badgeRemoteHost', 'remote chip sets DOM id');
    assert.equal(remoteBtn.hidden, true, 'hidden when zero remote agents exist');
    assert.equal(badgeWorking.textContent, '1');
    assert.equal(badgeYourMove.textContent, '0');
    assert.equal(badgeIdle.textContent, '0');
    assert.equal(badgeWaiting.textContent, '0');

    world.addAgent(makeRemoteAgent({ id: 'peer:mac:1', name: 'Lyra' }));
    world.addAgent(makeRemoteAgent({ id: 'peer:mac:2', name: 'Orin' }));
    bar.render();
    bar._renderCountTips();

    assert.equal(remoteBtn.hidden, false, 'visible when remote agents are live');
    assert.equal(bar.els.remoteHostNum.textContent, '2');
    assert.equal(bar.els.remoteHostCap.textContent, 'MAC');
    assert.match(remoteBtn.dataset.tip, /2 on Mac · 1 local/);
    assert.match(remoteBtn.dataset.tip, /Click to frame/);

    remoteBtn.click();
    assert.equal(frameClicks, 1, 'clicking remote chip frames remote agents');

    // Multiple remote hosts switch caption to REMOTE.
    world.addAgent(makeAgent({
        id: 'peer:mini:1',
        name: 'Taro',
        projectPath: '/Users/bob/app',
        host: { id: 'mini', label: 'Mini', remote: true },
    }));
    bar.render();
    bar._renderCountTips();
    assert.equal(bar.els.remoteHostNum.textContent, '3');
    assert.equal(bar.els.remoteHostCap.textContent, 'REMOTE');
    assert.match(remoteBtn.dataset.tip, /2 on Mac · 1 on Mini · 1 local/);
});

// ─── 4. Sidebar remote host pills ────────────────────────────────────────────

test('Sidebar marks remote rows and remote project headers with MAC pill while leaving local unmarked', (t) => {
    const sidebarEl = new TestElement('aside');
    const listEl = new TestElement('div');
    const countEl = new TestElement('span');
    const elements = new Map([
        ['sidebar', sidebarEl],
        ['agentList', listEl],
        ['sidebarCount', countEl],
    ]);

    let sidebar;
    installFolioGlobals(t, {
        Node: TestElement,
        Image: class { set src(_) {} },
        window: Object.assign(new EventTarget(), { localStorage: null }),
        document: Object.assign(new EventTarget(), {
            hidden: false,
            body: new TestElement('body'),
            activeElement: null,
            getElementById: id => elements.get(id) || null,
            createElement: tag => new TestElement(tag),
            createElementNS: (_ns, tag) => new TestElement(tag),
            createTextNode: textContent => ({ nodeType: 3, textContent, nodeValue: textContent, remove() {} }),
        }),
    }, () => sidebar?.destroy());

    const local = makeAgent({ id: 'local-1', name: 'Kael', projectPath: '/home/user/local-app' });
    const remote = makeRemoteAgent({ id: 'peer:mac:1', name: 'Lyra', projectPath: '/Users/alice/mac-app' });
    assert.notEqual(
        sidebarListRowKey(local),
        sidebarListRowKey(makeAgent({ ...local, host: { id: 'mac', label: 'Mac', remote: true } })),
        'sidebarListRowKey reacts to host changes',
    );

    const world = new World();
    world.addAgent(local);
    world.addAgent(remote);
    sidebar = new Sidebar(world);
    sidebar.isCollapsed = false;
    sidebar.render();

    const localGroup = sidebar._projectGroups.get('/home/user/local-app');
    const remoteGroup = sidebar._projectGroups.get('/Users/alice/mac-app');
    assert.equal(localGroup._sidebarRefs.host.hidden, true, 'local project header hides host pill');
    assert.equal(remoteGroup._sidebarRefs.host.hidden, false, 'remote project header shows host pill');
    assert.equal(remoteGroup._sidebarRefs.host.textContent, 'MAC');

    const localRow = sidebar._agentRows.get(local.id);
    const remoteRow = sidebar._agentRows.get(remote.id);
    assert.equal(localRow._sidebarRefs.host.parentNode, null, 'local row mounts zero host pill nodes');
    assert.equal(remoteRow._sidebarRefs.host.parentNode, remoteRow._sidebarRefs.name, 'remote row mounts host pill inside name');
    assert.equal(remoteRow._sidebarRefs.host.textContent, 'MAC');
    assert.match(remoteRow._sidebarRefs.tip, /Host Mac/);
    assert.match(remoteRow._sidebarRefs.select.getAttribute('aria-label'), /on Mac/);
});

// ─── 5. Dashboard remote host pills, openExternal guard & host filter chips ──

test('DashboardRenderer renders MAC pills, hides Open in Hobotnica for remote agents, and filters by host', (t) => {
    const gridEl = new TestElement('div');
    const attentionEl = new TestElement('div');
    const emptyEl = new TestElement('div');
    const parentEl = new TestElement('div');
    parentEl.append(attentionEl, gridEl, emptyEl);

    const elements = new Map([
        ['dashboardGrid', gridEl],
        ['dashboardAttentionQueue', attentionEl],
        ['dashboardEmpty', emptyEl],
    ]);

    let dash;
    installFolioGlobals(t, {
        Node: TestElement,
        Image: class { set src(_) {} },
        requestAnimationFrame: () => 1,
        cancelAnimationFrame: () => {},
        window: Object.assign(new EventTarget(), {
            matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
        }),
        document: Object.assign(new EventTarget(), {
            hidden: false,
            body: new TestElement('body'),
            activeElement: null,
            getElementById: id => elements.get(id) || null,
            createElement: tag => new TestElement(tag),
            createElementNS: (_ns, tag) => new TestElement(tag),
            createTextNode: textContent => ({ nodeType: 3, textContent, remove() {} }),
        }),
    }, () => dash?.destroy());

    const world = new World();
    const localWorking = makeAgent({
        id: 'local-1',
        name: 'Kael',
        projectPath: '/home/user/local-app',
        hobotnica: { threadId: 'thr-local' },
    });
    const remoteWorking = makeRemoteAgent({
        id: 'peer:mac:1',
        name: 'Lyra',
        projectPath: '/Users/alice/mac-app',
        hobotnica: { threadId: 'thr-remote' },
    });
    const remoteWaiting = makeRemoteAgent({
        id: 'peer:mac:2',
        name: 'Orin',
        status: AgentStatus.WAITING_ON_USER,
        projectPath: '/Users/alice/mac-app',
        hobotnica: { threadId: 'thr-remote-2' },
    });

    const focusedExternal = [];
    dash = new DashboardRenderer(world, {
        onFocusExternal: agent => focusedExternal.push(agent.id),
    });
    dash.active = true;

    // With only local agents, no host filter chips appear.
    world.addAgent(localWorking);
    dash.render();
    assert.equal(
        attentionEl.querySelectorAll('.dashboard-attention__item').filter(b => b.dataset.filterKey?.startsWith('host:')).length,
        0,
        'host filter chips stay hidden when all agents are local',
    );

    // Once remote agents arrive, host filters, section pills, row pills, and call-card pills appear.
    world.addAgent(remoteWorking);
    world.addAgent(remoteWaiting);
    dash.render();

    const localHostBtn = attentionEl.querySelector('[data-filter-key="host:local"]');
    const macHostBtn = attentionEl.querySelector('[data-filter-key="host:remote:mac"]');
    assert.ok(localHostBtn, 'Local host filter chip appears when remote agents exist');
    assert.ok(macHostBtn, 'Mac host filter chip appears when Mac agents exist');
    assert.match(localHostBtn.textContent, /Local 1/);
    assert.match(macHostBtn.textContent, /Mac 2/);

    const localSection = dash._sectionEls.get('/home/user/local-app');
    const remoteSection = dash._sectionEls.get('/Users/alice/mac-app');
    assert.equal(localSection._sectionRefs.hostPill.hidden, true, 'local section hides host pill');
    assert.equal(remoteSection._sectionRefs.hostPill.hidden, false, 'remote section shows host pill');
    assert.equal(remoteSection._sectionRefs.hostPill.textContent, 'MAC');

    const localCard = dash.cards.get(localWorking.id);
    const remoteCard = dash.cards.get(remoteWorking.id);
    const callCard = dash.cards.get(remoteWaiting.id);
    assert.equal(localCard._elements.hostPill.hidden, true);
    assert.equal(remoteCard._elements.hostPill.hidden, false);
    assert.equal(remoteCard._elements.hostPill.textContent, 'MAC');

    // Open in Hobotnica is visible for local agent, hidden & non-triggering for remote agents.
    assert.equal(localCard._elements.openExternal.style.display, '');
    assert.equal(remoteCard._elements.openExternal.style.display, 'none');
    assert.equal(callCard._elements.call.openExternal.style.display, 'none');
    localCard._elements.openExternal.click();
    remoteCard._elements.openExternal.click();
    callCard._elements.call.openExternal.click();
    assert.deepEqual(focusedExternal, [localWorking.id], 'onFocusExternal fires only for local agents');

    // Bell-lane call card meta includes MAC pill.
    const callHostPill = callCard._elements.call.meta.querySelector('.dash-card__host-pill--call');
    assert.ok(callHostPill, 'bell-lane call card includes MAC host pill');
    assert.equal(callHostPill.textContent, 'MAC');

    // Host filter narrows visible agents accurately.
    dash._hostFilters.add('remote:mac');
    dash._controlsSignature = '';
    dash.render();
    assert.equal(dash.cards.has(localWorking.id), false, 'Mac host filter hides local agent');
    assert.equal(dash.cards.has(remoteWorking.id), true, 'Mac host filter keeps remote working agent');
    assert.equal(dash.cards.has(remoteWaiting.id), true, 'Mac host filter keeps remote waiting agent');

    const clearBtn = attentionEl.querySelector('[data-filter-key="clear"]');
    assert.ok(clearBtn, 'Clear filters button appears when host filter is active');
    clearBtn.click();
    assert.equal(dash._hostFilters.size, 0, 'Clear filters resets host filter');
});
