import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import test from 'node:test';

import { PNG } from 'pngjs';

import './support/adapter-fixture-env.cjs';
import { withPixelDocument } from './support/canvas-pixel-fixture.mjs';
import { FolioLayoutElement, installFolioGlobals, raster } from './support/dashboard-folio-dom.mjs';
import { Agent } from '../../claudeville/src/domain/entities/Agent.js';
import { World } from '../../claudeville/src/domain/entities/World.js';
import { AgentStatus } from '../../claudeville/src/domain/value-objects/AgentStatus.js';
import {
    chiefOfStaffRepoKey,
    getModelVisualIdentity,
    normalizeChiefOfStaffScope,
} from '../../claudeville/src/presentation/shared/ModelVisualIdentity.js';
import {
    agentPortraitSignature,
    chiefOfStaffPresentation,
    modelPresentation,
} from '../../claudeville/src/presentation/shared/AgentPresentation.js';
import { AvatarCanvas, chiefOfStaffPortraitAccent } from '../../claudeville/src/presentation/shared/AvatarCanvas.js';
import { ActivityPanel } from '../../claudeville/src/presentation/shared/ActivityPanel.js';
import { AgentSearchIndex } from '../../claudeville/src/presentation/shared/SearchIndex.js';
import { Sidebar, sidebarListRowKey } from '../../claudeville/src/presentation/shared/Sidebar.js';
import { villagerHoverLine } from '../../claudeville/src/presentation/shared/WorldHoverPlate.js';
import {
    agentPaletteVariant, srgbToOklab,
} from '../../claudeville/src/domain/utils/PaletteSwap.js';
import {
    canvasPoseCell, clearLayerCaches, modelLayerSheet, paletteIdentity, recolorCellBytes, writePaletteRow,
} from '../../claudeville/src/presentation/character-mode/AgentLayerRecords.js';
import { Compositor } from '../../claudeville/src/presentation/character-mode/Compositor.js';
import { packGeometryPixels } from '../../claudeville/src/presentation/character-mode/gpu/GpuSceneBuilder.js';
import { DashboardRenderer } from '../../claudeville/src/presentation/dashboard-mode/DashboardRenderer.js';

const require = createRequire(import.meta.url);
const portraitRenderer = require('../../claudeville/services/portraitRenderer.js');
const { createPortraitRoutes } = require('../../claudeville/server/portraitRoutes.js');
const { hobotnicaPush } = require('../../claudeville/adapters/hobotnicaPush.js');

const NEON = 'agent.gemini.neon';
const SOVEREIGN = 'agent.gemini.neon.sovereign';
const NEON_BODIES = [NEON, `${NEON}.b`, `${NEON}.c`];
const SCOPES = [null, 'project', 'global'];
const REPO_BODIES = [
    ['pharos-watch', `${NEON}.pharos`],
    ['claude-ville', `${NEON}.claudeville`],
    ['hobotnica', `${NEON}.hobotnica`],
];
const IDS = Array.from({ length: 64 }, (_, i) => `neon-${i}`);
const neonBody = (id, ...options) => getModelVisualIdentity('gemini-4-neon', 'xhigh', 'antigravity', id, ...options).spriteId;
// An id whose plain Neon body is not the base sheet, so pinning is visible.
const HASHED_ID = IDS.find(id => neonBody(id) !== NEON);

// Set after construction, as a live update does.
function makeAgent(chiefOfStaffScope = null, overrides = {}) {
    const agent = new Agent({
        id: HASHED_ID,
        name: 'Steward',
        provider: 'antigravity',
        model: 'gemini-4-neon',
        effort: 'xhigh',
        status: AgentStatus.WORKING,
        projectPath: '/home/user/repo',
        ...overrides,
    });
    agent.chiefOfStaffScope = chiefOfStaffScope;
    return agent;
}

// ─── DOM fixture: the folio mini-DOM plus an innerHTML parser ────────────────

class TestElement extends FolioLayoutElement {
    prepend(...nodes) {
        for (const node of nodes.reverse()) this.insertBefore(node, this.firstChild);
    }
    getContext() {
        return raster(64, 64).ctx;
    }
    scrollIntoView() {}
    set innerHTML(html) {
        this.replaceChildren();
        const stack = [this];
        for (const [, closing, tag, attrs = '', text] of String(html || '').matchAll(/<(\/)?([a-z0-9-]+)([^>]*)>|([^<]+)/gi)) {
            const parent = stack.at(-1);
            if (text !== undefined) {
                if (text.trim()) parent.appendChild(textNode(text));
            } else if (closing) {
                if (stack.length > 1) stack.pop();
            } else {
                const node = new TestElement(tag);
                for (const [, name, value = ''] of attrs.matchAll(/([a-z0-9_-]+)(?:="([^"]*)")?/gi)) {
                    if (name === 'style') node.style.display = /display:\s*none/.test(value) ? 'none' : '';
                    else node.setAttribute(name, value);
                }
                parent.appendChild(node);
                stack.push(node);
            }
        }
    }
}

function textNode(textContent) {
    return { nodeType: 3, textContent, nodeValue: textContent, remove() {} };
}

function installDom(t, elements, cleanup) {
    installFolioGlobals(t, {
        Node: TestElement,
        Image: class { set src(_) {} },
        requestAnimationFrame: () => 1,
        cancelAnimationFrame: () => {},
        window: Object.assign(new EventTarget(), {
            localStorage: null,
            matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
        }),
        document: Object.assign(new EventTarget(), {
            hidden: false,
            body: new TestElement('body'),
            activeElement: null,
            getElementById: id => elements[id] || null,
            createElement: tag => new TestElement(tag),
            createElementNS: (_ns, tag) => new TestElement(tag),
            createTextNode: textNode,
        }),
    }, cleanup);
}

// ─── 1. Identity ─────────────────────────────────────────────────────────────

test('Chief of Staff scopes normalize to project, global or null', () => {
    for (const value of ['project', ' Project ', 'PROJECT']) assert.equal(normalizeChiefOfStaffScope(value), 'project');
    for (const value of ['global', '\tGlobal\n']) assert.equal(normalizeChiefOfStaffScope(value), 'global');
    for (const value of [null, undefined, '', 'chief', 'constructor', 0, true, {}]) {
        assert.equal(normalizeChiefOfStaffScope(value), null);
        assert.equal(chiefOfStaffPresentation({ chiefOfStaffScope: value }), null);
    }
    assert.equal(chiefOfStaffPresentation(null), null);
});

test('a Neon Project CoS pins to Prism-Arc Sovereign, Global CoS routes to Celestial Scales Sovereign, and plain Neon still hashes', () => {
    assert.deepEqual([...new Set(IDS.map(id => neonBody(id)))].sort(), NEON_BODIES);
    for (const model of ['gemini-4-neon', 'gemini-pro-orchestrator-neon']) {
        for (const [chiefOfStaffScope, expected] of [['project', NEON], ['global', SOVEREIGN], [' Global ', SOVEREIGN]]) {
            for (const id of IDS) {
                const identity = getModelVisualIdentity(model, 'xhigh', 'antigravity', id, { chiefOfStaffScope });
                assert.equal(identity.spriteId, expected, `${model} ${chiefOfStaffScope} ${id}`);
            }
        }
    }
});

test('repo naming recognizes only known checkouts, Git metadata and the two worktree layouts', () => {
    for (const [input, expected] of [
        ['  C:\\Work\\PHAROS-WATCH.git\\  ', 'pharos-watch'],
        ['/git/claude-ville/.git/worktrees/feature/HEAD', 'claude-ville'],
        ['/git/pharos-watch/.worktrees/hobotnica', 'pharos-watch'],
        ['/home/u/.local/share/hobotnica/worktrees/claude-ville/hobotnica-1234', 'claude-ville'],
        [{ repoRoot: '/git/hobotnica', projectPath: '/git/claude-ville' }, 'hobotnica'],
        [{ project: '/work/Claude-Ville///' }, 'claude-ville'],
        [{ cwd: '/git/hobotnica/.git' }, 'hobotnica'],
        [{ projectPath: '/unknown', projectName: ' PHAROS-WATCH ' }, 'pharos-watch'],
        ['/git/claude-ville/src', null], ['/worktrees/hobotnica/sub/dir', null],
        ['pharos-watch-old', null], ['constructor', null], [null, null], [{ repoRoot: 4 }, null],
    ]) assert.equal(chiefOfStaffRepoKey(input), expected, JSON.stringify(input));
});

test('repo chiefs redraw the same avatar and sidebar row without changing the scope or palette', t => {
    const agent = makeAgent('project');
    installDom(t, {}, () => avatar.destroy());
    const avatar = new AvatarCanvas(agent, 'roster');
    avatar.spriteId = NEON;
    avatar.spriteFailed = true;
    const painted = new Set();
    const signatures = new Set();
    const rows = new Set();
    for (const [repo, expected] of [...REPO_BODIES, ['other-repo', NEON]]) {
        agent.repoRoot = `/git/${repo}`;
        const identity = modelPresentation(agent).identity;
        assert.equal(identity.spriteId, expected);
        assert.equal(identity.chiefOfStaffRepo, repo === 'other-repo' ? null : repo);
        assert.equal(neonBody(HASHED_ID, { chiefOfStaffScope: 'global', repoRoot: agent.repoRoot }), SOVEREIGN);
        assert.equal(neonBody(HASHED_ID, { repoRoot: agent.repoRoot }), neonBody(HASHED_ID));
        avatar.draw();
        assert.equal(avatar.spriteFailed, false);
        assert.equal(avatar._paintedKey, avatar._renderKey(identity, agent.appearance));
        painted.add(avatar._renderKey({ ...identity, spriteId: NEON }, agent.appearance));
        signatures.add(agentPortraitSignature(agent));
        rows.add(sidebarListRowKey(agent));
    }
    for (const keys of [painted, signatures, rows]) assert.equal(keys.size, 4);
});

test('the scope is on every identity branch and changes nothing else', () => {
    for (const [model, effort, provider] of [
        ['gemini-4-neon', 'xhigh', 'antigravity'],
        ['claude-opus-5-5', 'high', 'claude'],
        ['deepseek-flash', 'high', 'deepseek'],
        ['gpt-6-luna', 'high', 'codex'],
        ['mystery-model', null, 'mystery'],
    ]) {
        const plain = getModelVisualIdentity(model, effort, provider, HASHED_ID);
        assert.equal(plain.chiefOfStaffScope, null, model);
        for (const options of [undefined, null, {}, { chiefOfStaffScope: 'chief' }]) {
            assert.deepEqual(getModelVisualIdentity(model, effort, provider, HASHED_ID, options), plain, model);
        }
        for (const scope of ['project', 'global']) {
            const chief = getModelVisualIdentity(model, effort, provider, HASHED_ID, { chiefOfStaffScope: scope });
            assert.deepEqual(chief, {
                ...plain,
                chiefOfStaffScope: scope,
                spriteId: plain.modelClass === 'neon' ? (scope === 'global' ? SOVEREIGN : NEON) : plain.spriteId,
            }, `${model} ${scope}`);
        }
    }
    assert.equal(modelPresentation(makeAgent('global')).identity.chiefOfStaffScope, 'global');
});

// ─── 2. Hover plate and search ───────────────────────────────────────────────

test('the hover line names the rank right after the villager', () => {
    const options = { buildingType: 'command', now: 0 };
    const line = (scope, overrides) => villagerHoverLine(makeAgent(scope, { currentTool: 'Bash', ...overrides }), options);
    assert.match(line('global'), /^Steward · Global CoS · Command · Bash/);
    assert.match(line('project'), /^Steward · Project CoS · Command · Bash/);
    assert.match(line(null), /^Steward · Command · Bash/);
    assert.match(line('project', { host: { id: 'mac', label: 'Mac', remote: true } }), /^Steward · Project CoS · Mac · Command/);
});

test('search finds a Chief of Staff by title, short form and scope', () => {
    const index = new AgentSearchIndex();
    const chiefs = { global: makeAgent('global', { id: 'g' }), project: makeAgent('project', { id: 'p' }) };
    // A path that merely contains `cos` must rank below a real chief.
    const plain = makeAgent(null, { id: 'plain', projectPath: '/srv/cosmos' });
    for (const agent of [plain, chiefs.global, chiefs.project]) index.upsert(agent);
    const hits = query => index.search(query).map(hit => hit.agentId);

    assert.deepEqual(hits('chief of staff'), ['g', 'p']);
    assert.deepEqual(hits('CoS'), ['g', 'p', 'plain']);
    assert.deepEqual(hits('global cos'), ['g']);
    assert.deepEqual(hits('project cos'), ['p']);

    const revision = index.revision;
    chiefs.project.chiefOfStaffScope = null;
    assert.equal(index.upsert(chiefs.project), true, 'a demotion re-indexes the agent');
    assert.ok(index.revision > revision);
    assert.deepEqual(hits('chief of staff'), ['g']);
});

// ─── 3. Portrait accent, avatars and server portraits ────────────────────────

test('the portrait accent is whole opaque pixels inside the box, crowned only for global', () => {
    for (const [width, height] of [[64, 64], [44, 40], [32, 32], [26, 26]]) {
        const centred = {};
        for (const scope of ['project', 'global']) {
            const pixels = chiefOfStaffPortraitAccent(scope, width, height);
            assert.ok(pixels.length > 0);
            assert.equal(new Set(pixels.map(([x, y]) => `${x},${y}`)).size, pixels.length, 'stamps never overlap');
            for (const [x, y, color] of pixels) {
                assert.ok(Number.isInteger(x) && Number.isInteger(y));
                assert.ok(x >= 0 && x < width && y >= 0 && y < height);
                assert.match(color, /^#[0-9a-f]{6}$/);
            }
            assert.ok(pixels.some(([, , color]) => color === '#060402'), 'ink keyline');
            const colors = new Set(pixels.map(([, , color]) => color));
            for (const cyan of ['#54deff', '#208ab8']) assert.equal(colors.has(cyan), scope === 'project', `cyan is the project rank: ${cyan}`);
            for (const gilt of ['#ebb754', '#fae174']) assert.equal(colors.has(gilt), scope === 'global', `gilt is the global rank: ${gilt}`);
            if (scope === 'global') assert.equal([...colors].filter(color => isCyan(hexRgb(color))).length, 0, 'no cool gem left in the crown');
            centred[scope] = pixels.some(([x]) => Math.abs(x - width / 2) <= 2);
        }
        assert.deepEqual(centred, { project: false, global: true });
    }
    for (const scope of [null, undefined, '', 'chief', 'constructor']) {
        assert.deepEqual(chiefOfStaffPortraitAccent(scope, 64, 64), []);
    }
});

const hexRgb = hex => [1, 3, 5].map(i => Number.parseInt(hex.slice(i, i + 2), 16));

// Prism glass: OKLab hue 150-262 with visible chroma. Royal azure starts past it.
function isCyan([r, g, b]) {
    const [, A, B] = srgbToOklab(r, g, b);
    const hue = (Math.atan2(B, A) * 180 / Math.PI + 360) % 360;
    return Math.hypot(A, B) >= 0.035 && hue >= 150 && hue <= 262;
}

function countCyan(data) {
    let count = 0;
    for (let i = 0; i < data.length; i += 4) if (data[i + 3] && isCyan([data[i], data[i + 1], data[i + 2]])) count++;
    return count;
}

const characterPng = (spriteId, name) => PNG.sync.read(fs.readFileSync(
    new URL(`../../claudeville/assets/sprites/characters/${spriteId}/${name}.png`, import.meta.url),
));
const neonPng = name => characterPng(NEON, name);
const sovereignPng = name => characterPng(SOVEREIGN, name);

test('avatars repaint on a rank change and draw the shared accent', t => {
    installDom(t, {}, () => avatar?.destroy());
    const fills = [];
    const ctx = Object.assign(raster(64, 64).ctx, {
        fillRect(x, y, w, h) { fills.push([x, y, w, h, this.fillStyle]); },
    });
    globalThis.document.createElement = tag => Object.assign(new TestElement(tag), { getContext: () => ctx });
    const agent = makeAgent(null);
    let avatar = new AvatarCanvas(agent, 'sheet');
    const keys = [];
    const painted = {};
    for (const size of ['sheet', 'roster']) {
        avatar.destroy();
        avatar = new AvatarCanvas(agent, size);
        for (const scope of SCOPES) {
            agent.chiefOfStaffScope = scope;
            fills.length = 0;
            avatar.draw();
            keys.push(avatar._paintedKey);
            painted[`${size}|${scope}`] = [...fills];
            fills.length = 0;
            avatar.draw();
            assert.equal(fills.length, 0, 'an unchanged rank repaints nothing');
        }
        agent.chiefOfStaffScope = null;
    }
    assert.equal(new Set(keys).size, keys.length, 'one render key per size and rank');
    for (const scope of ['project', 'global']) {
        const tail = (size, box, px) => {
            const accent = chiefOfStaffPortraitAccent(scope, box, box);
            assert.deepEqual(
                painted[`${size}|${scope}`].slice(-accent.length),
                accent.map(([x, y, color]) => [x * px, y * px, px, px, color]),
            );
        };
        tail('sheet', 64, 1);
        // Shown at half size: every accent pixel is a 2x2 block of the canvas.
        tail('roster', 32, 2);
    }
    assert.equal(new Set(SCOPES.map(scope => agentPortraitSignature(makeAgent(scope)))).size, 3);
});

function pixelAt({ data, width }, x, y) {
    const i = (y * width + x) * 4;
    return [...data.subarray(i, i + 4)];
}

test('server portraits route Project CoS to Neon and Global CoS to bespoke Sovereign with distinct cache entries', () => {
    portraitRenderer.clearPortraitCache();
    for (const size of [64, 32]) {
        const render = (chiefOfStaffScope, extra) => portraitRenderer.renderAgentPortrait({
            model: 'gemini-4-neon', provider: 'antigravity', effort: 'xhigh', agentId: HASHED_ID, chiefOfStaffScope, size, ...extra,
        });
        const before = portraitRenderer.getPortraitCacheStats().portraits;
        const [plain, project, global] = SCOPES.map(scope => render(scope));
        assert.equal(portraitRenderer.getPortraitCacheStats().portraits, before + 3);
        assert.equal(plain.spriteId, neonBody(HASHED_ID));
        assert.notEqual(plain.spriteId, NEON);
        assert.equal(project.spriteId, NEON);
        assert.equal(global.spriteId, SOVEREIGN);
        assert.equal(new Set([plain.etag, project.etag, global.etag]).size, 3);
        assert.equal(render(' GLOBAL '), global, 'the cache key holds the normalized scope');
        assert.equal(render('chief'), plain);

        // Each tier wears its natively authored portrait plus its rank accent —
        // zero runtime Sovereign LUT double-recoloring on Global CoS.
        for (const [scope, spriteId, result] of [['project', NEON, project], ['global', SOVEREIGN, global]]) {
            const base = portraitRenderer.decodePng(portraitRenderer.renderSpritePortrait({
                spriteId, paletteKey: 'gemini', variant: result.variant, size,
            }).png);
            // A mood tints the bust, never the crest.
            for (const { png } of [result, render(scope, { mood: 'blocked' })]) {
                const image = portraitRenderer.decodePng(png);
                for (const [x, y, color] of chiefOfStaffPortraitAccent(scope, size, size)) {
                    const n = Number.parseInt(color.slice(1), 16);
                    assert.deepEqual(pixelAt(image, x, y), [n >> 16, (n >> 8) & 255, n & 255, 255]);
                }
            }
            const image = portraitRenderer.decodePng(result.png);
            const accent = new Set(chiefOfStaffPortraitAccent(scope, size, size).map(([x, y]) => `${x},${y}`));
            let changed = 0;
            for (let y = 0; y < size; y++) {
                for (let x = 0; x < size; x++) {
                    if (accent.has(`${x},${y}`)) continue;
                    const [pixel, authoredPixel] = [pixelAt(image, x, y), pixelAt(base, x, y)];
                    assert.equal(pixel[3], authoredPixel[3]);
                    if (pixel.join() !== authoredPixel.join()) changed++;
                }
            }
            assert.equal(changed, 0, `${scope} portrait matches its natively authored bust without extra recoloring`);
            if (scope === 'project') {
                assert.ok(countCyan(image.data) > size / 4);
            } else {
                assert.equal(countCyan(image.data), 0, 'no cyan on the natively authored Sovereign bust');
            }
        }
    }
    // Rank is not a body for other models: the crest alone changes.
    const opus = scope => portraitRenderer.renderAgentPortrait({
        model: 'claude-opus-5-5', provider: 'claude', agentId: 'opus-1', chiefOfStaffScope: scope,
    });
    assert.equal(opus('global').spriteId, opus(null).spriteId);
    assert.notEqual(opus('global').etag, opus(null).etag);
});

test('bespoke Sovereign sheets, reactive portraits and emissive sidecars are natively authored without cyan bleed', () => {
    for (const name of ['sheet', 'actions', 'portrait', 'portrait.alert', 'portrait.celebrate']) {
        const { data } = sovereignPng(name);
        assert.equal(countCyan(data), 0, `${SOVEREIGN}/${name}.png stays cyan-free`);
    }
    for (const name of ['sheet.emissive', 'actions.emissive']) {
        const { data } = sovereignPng(name);
        assert.equal(countCyan(data), 0, `${SOVEREIGN}/${name}.png emits warm gold, never cyan`);
        let lit = 0;
        for (let i = 0; i < data.length; i += 4) {
            if (!data[i + 3]) continue;
            lit++;
            assert.ok(data[i] > data[i + 2] && data[i] > 200, `${name} glows warm gold`);
        }
        assert.ok(lit > 100, `${name} has emissive solar pixels`);
    }
    // Project CoS base body stays untouched with its prism-cyan accents.
    assert.ok(countCyan(neonPng('sheet').data) > 1000);
});

test('Sovereign world bodies render identically on GPU and Canvas paths with warm emissive sidecars', t => {
    const identity = paletteIdentity(SOVEREIGN, 0, null, ['#d4984e']);
    const envoy = paletteIdentity(SOVEREIGN, 0, null, ['#d4984e'], { envoy: true });
    assert.notEqual(identity.key, envoy.key);
    const row = new Uint8Array(256);
    writePaletteRow(row, identity);

    const previous = globalThis.ImageData;
    globalThis.ImageData = class {
        constructor(data, width, height) { Object.assign(this, { data, width, height }); }
    };
    clearLayerCaches();
    t.after(() => {
        clearLayerCaches();
        if (previous) globalThis.ImageData = previous;
        else delete globalThis.ImageData;
    });
    withPixelDocument((doc) => {
        const sprite = (name) => {
            const { width, height, data } = sovereignPng(name);
            return doc.makeSprite(width, height, target => target.set(data));
        };
        const pixels = canvas => canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data;
        const channels = { material: sprite('sheet.material'), occluder: sprite('sheet.occluder'), emissive: sprite('sheet.emissive') };
        const source = sprite('sheet');
        const assets = { get: () => source, getSidecar: (_id, name) => channels[name] };
        const authored = { sheet: pixels(source), emissive: pixels(channels.emissive) };
        const layer = (strip = null, group = null, lod = false) => modelLayerSheet(
            assets, SOVEREIGN, strip, group, null, packGeometryPixels, null, lod,
        );

        const global = layer();
        assert.equal(global.emission, channels.emissive, 'GPU uses the authored Sovereign emissive sidecar directly');
        assert.equal(countCyan(pixels(global.source)), 0);
        assert.equal(countCyan(pixels(global.emission)), 0);
        assert.deepEqual(pixels(source), authored.sheet);
        assert.deepEqual(pixels(channels.emissive), authored.emissive);
        const crowd = layer(null, null, true);
        assert.equal(crowd.emission, null);
        assert.equal(countCyan(pixels(crowd.source)), 0);

        for (let dir = 0; dir < 8; dir++) {
            const cell = { sx: dir * 92, sy: 6 * 92, sw: 92, sh: 92 };
            const read = canvas => canvas.getContext('2d').getImageData(cell.sx, cell.sy, 92, 92).data;
            const gpu = read(global.source);
            recolorCellBytes(gpu, read(global.geometry), row, true);
            assert.deepEqual(gpu, pixels(canvasPoseCell(assets, identity, source, cell)), `direction ${dir}`);
        }

        const strip = {
            image: sprite('actions'),
            channels: { material: sprite('actions.material'), emissive: sprite('actions.emissive') },
            meta: { groups: { celebrate: { rows: [25, 27] } } },
        };
        const pose = layer(strip, 'celebrate');
        assert.equal(pose.emission.height, 3 * 92);
        assert.ok(pixels(pose.emission).some(Boolean));
        assert.equal(countCyan(pixels(pose.emission)), 0);
        assert.equal(countCyan(pixels(pose.source)), 0);

        const compositor = new Compositor({
            get: () => source, getDims: () => ({ w: source.width, h: source.height }),
            getEntry: () => ({ paletteSource: { robe: ['#963746', '#8c3344', '#5a142a'] } }), palettes: {},
        });
        try {
            const body = compositor.spriteFor(SOVEREIGN, 'gemini', 0);
            assert.deepEqual(pixels(body), authored.sheet);
            const gesture = compositor.stripFor('sovereign', source, { baseSpriteId: SOVEREIGN, paletteVariant: 0 });
            assert.deepEqual(pixels(gesture), authored.sheet);
        } finally {
            compositor.dispose();
        }
    });
});

test('avatar busts and the server portrait agree across reactive expressions for both Project and Global CoS', t => {
    const render = (chiefOfStaffScope, extra) => portraitRenderer.decodePng(portraitRenderer.renderAgentPortrait({
        model: 'gemini-4-neon', provider: 'antigravity', effort: 'xhigh', agentId: HASHED_ID, chiefOfStaffScope, ...extra,
    }).png);
    withPixelDocument((doc) => {
        for (const [name, status] of [['portrait'], ['portrait.alert', 'waiting_on_user'], ['portrait.celebrate', 'completed']]) {
            const makeBust = spriteId => {
                const { width, height, data } = characterPng(spriteId, name);
                return doc.makeSprite(width, height, target => target.set(data));
            };
            const busts = { [NEON]: makeBust(NEON), [SOVEREIGN]: makeBust(SOVEREIGN) };
            const paletteSources = {
                [NEON]: { robe: ['#3e4652', '#262b38'] },
                [SOVEREIGN]: { robe: ['#963746', '#8c3344', '#5a142a'] },
            };
            const recolor = (scope) => {
                const agent = makeAgent(scope);
                const { identity } = modelPresentation(agent);
                const spriteId = scope === 'global' ? SOVEREIGN : NEON;
                const canvas = AvatarCanvas.prototype._recoloredBust.call(
                    { agent }, busts[spriteId], `${spriteId}/${name}.png`, identity, spriteId, paletteSources[spriteId],
                );
                return { canvas, data: canvas.getContext('2d').getImageData(0, 0, 64, 64).data };
            };
            const drawn = Object.fromEntries(SCOPES.map(scope => [scope, recolor(scope)]));
            assert.deepEqual(drawn.project.data, drawn.null.data);
            assert.ok(countCyan(drawn.project.data) > 100);
            assert.notEqual(drawn.global.canvas, drawn.project.canvas);
            assert.equal(countCyan(drawn.global.data), 0);
            for (const scope of ['project', 'global']) {
                const accent = new Set(chiefOfStaffPortraitAccent(scope, 64, 64).map(([x, y]) => `${x},${y}`));
                const image = render(scope, { expression: name.split('.')[1] || 'default', status });
                for (let y = 0; y < 64; y++) {
                    for (let x = 0; x < 64; x++) {
                        if (accent.has(`${x},${y}`)) continue;
                        assert.deepEqual(pixelAt(image, x, y), pixelAt({ data: drawn[scope].data, width: 64 }, x, y), `${name} ${scope} ${x},${y}`);
                    }
                }
            }
        }
    });

    // Without its bust a portrait is cropped from the sheet's idle cell.
    const readFileSync = fs.readFileSync;
    portraitRenderer.clearPortraitCache();
    const mock = t.mock.method(fs, 'readFileSync', (file, ...args) => {
        if (/portrait[^/]*\.png$/.test(String(file))) throw new Error('no bust');
        return readFileSync(file, ...args);
    });
    try {
        const [project, global] = [render('project'), render('global')];
        assert.ok(countCyan(project.data) > 100);
        assert.equal(countCyan(global.data), 0);
        for (const [scope, spriteId, rendered] of [['project', NEON, project], ['global', SOVEREIGN, global]]) {
            const plain = portraitRenderer.decodePng(portraitRenderer.renderSpritePortrait({
                spriteId, paletteKey: 'gemini', variant: agentPaletteVariant(HASHED_ID, 'gemini-4-neon', 'gemini'),
            }).png);
            const accent = new Set(chiefOfStaffPortraitAccent(scope, 64, 64).map(([x, y]) => `${x},${y}`));
            for (let i = 0; i < 64 * 64; i++) {
                const [x, y] = [i % 64, Math.floor(i / 64)];
                if (!accent.has(`${x},${y}`)) assert.deepEqual(pixelAt(rendered, x, y), pixelAt(plain, x, y));
            }
        }
    } finally {
        mock.mock.restore();
        portraitRenderer.clearPortraitCache();
    }
});

test('the portrait route takes the rank from the query, the live session or the push entry', t => {
    const session = { sessionId: 'antigravity-chief', provider: 'antigravity', model: 'gemini-4-neon', reasoningEffort: 'xhigh' };
    const routes = createPortraitRoutes({ bootId: 'test', getLiveSessionsForPortrait: () => [session], getCachedTeams: () => [] });
    const render = t.mock.method(portraitRenderer, 'renderAgentPortrait');
    const push = t.mock.method(hobotnicaPush, 'resolveCanonicalEntry', () => null);
    const get = (query) => {
        const response = {};
        routes.handleGetPortrait({ method: 'GET', headers: {} }, {
            writeHead(status, headers) { Object.assign(response, { status, headers }); },
            end(body) { response.body = body; },
        }, new URL(`http://fixture/api/portrait?${query}`));
        assert.equal(response.status, 200, query);
        return { scope: render.mock.calls.at(-1).arguments[0].chiefOfStaffScope, headers: response.headers };
    };
    const anonymous = `model=gemini-4-neon&provider=antigravity&agentId=${HASHED_ID}`;
    const live = 'sessionId=antigravity-chief';

    // Query parameters, normalized; an unknown value is no rank.
    assert.equal(get(anonymous).scope, null);
    assert.equal(get(`${anonymous}&chiefOfStaffScope=Project`).scope, 'project');
    assert.equal(get(`${anonymous}&cosScope=global`).scope, 'global');
    assert.equal(get(`${anonymous}&chiefOfStaffScope=chief`).scope, null);
    assert.equal(get(`${anonymous}&chiefOfStaffScope=project`).headers['X-ClaudeVille-Sprite-Id'], NEON);
    assert.equal(get(`${anonymous}&cosScope=global`).headers['X-ClaudeVille-Sprite-Id'], SOVEREIGN);

    // The matched live session, at either place the adapters put it.
    assert.equal(get(live).scope, null);
    const plainTag = get(live).headers.ETag;
    session.chiefOfStaffScope = 'project';
    const projectTag = get(live).headers.ETag;
    assert.equal(get(live).scope, 'project');
    assert.equal(get(`${live}&chiefOfStaffScope=bogus`).scope, 'project', 'an unknown query value falls back');
    assert.equal(get(`${live}&chiefOfStaffScope=global`).scope, 'global', 'a valid query value wins');
    session.chiefOfStaffScope = null;
    session.hobotnica = { chiefOfStaffScope: 'global' };
    assert.equal(get(live).scope, 'global');
    assert.equal(new Set([plainTag, projectTag, get(live).headers.ETag]).size, 3, 'a promotion is a new ETag');

    // A push entry that no session on disk matches yet.
    push.mock.mockImplementation(() => ({
        canonicalId: 'pushed', entry: { provider: 'antigravity', model: 'gemini-4-neon', chiefOfStaffScope: 'project' },
    }));
    assert.equal(get('threadId=thread-1').scope, 'project');
});

test('the portrait route prefers a bounded project query, live checkout, then push cwd', t => {
    const session = {
        sessionId: 'lead', hobotnica: { threadId: 'cold', chiefOfStaffScope: 'project' },
        provider: 'antigravity', model: 'gemini-4-neon', repoRoot: '/git/hobotnica',
        project: '/git/claude-ville', projectPath: '/git/pharos-watch',
    };
    const routes = createPortraitRoutes({ getLiveSessionsForPortrait: () => [session], getCachedTeams: () => [] });
    t.mock.method(hobotnicaPush, 'resolveCanonicalEntry', () => ({
        canonicalId: 'lead', entry: { cwd: '/push/hobotnica' },
    }));
    // Exercise the route and production identity resolver without a raster dependency.
    const render = t.mock.method(portraitRenderer, 'renderAgentPortrait', options => ({
        spriteId: neonBody(options.agentId, options), png: Buffer.alloc(0), variant: 0,
    }));
    const get = query => {
        let id;
        routes.handleGetPortrait({ method: 'GET', headers: {} }, {
            writeHead(status, headers) { id = headers['X-ClaudeVille-Sprite-Id']; }, end() {},
        }, new URL(`http://fixture/api/portrait?threadId=cold&${query}`));
        return id;
    };
    assert.equal(get('project=/work/pharos-watch&repoRoot=claude-ville'), `${NEON}.pharos`);
    assert.equal(get('repoRoot=claude-ville'), `${NEON}.claudeville`);
    assert.equal(get('project=claude-ville&cosScope=global'), SOVEREIGN);
    assert.equal(get(''), `${NEON}.hobotnica`);
    delete session.repoRoot;
    assert.equal(get(''), `${NEON}.claudeville`);
    delete session.project;
    assert.equal(get(''), `${NEON}.pharos`);
    delete session.projectPath;
    assert.equal(get(`project=${'a'.repeat(512)}/claude-ville`), `${NEON}.hobotnica`);
    assert.equal(render.mock.calls.at(-1).arguments[0].project, '/push/hobotnica');
});

// ─── 4. Sidebar, Dashboard and inspector ─────────────────────────────────────

test('a Sidebar row follows live rank changes and leaves other rows unmarked', (t) => {
    const elements = { sidebar: new TestElement('aside'), agentList: new TestElement('div') };
    let sidebar;
    installDom(t, elements, () => sidebar?.destroy());
    assert.equal(new Set(SCOPES.map(scope => sidebarListRowKey(makeAgent(scope)))).size, 3);

    const world = new World();
    const agent = makeAgent(null);
    world.addAgent(agent);
    world.addAgent(makeAgent(null, { id: 'other', name: 'Kael' }));
    sidebar = new Sidebar(world);
    sidebar.isCollapsed = false;
    sidebar.render();
    const row = sidebar._agentRows.get(agent.id);
    const { chief, info, select } = row._sidebarRefs;

    for (const [scope, badge, title] of [
        [null],
        ['project', 'PROJECT CoS', 'Project Chief of Staff'],
        ['global', 'GLOBAL CoS', 'Global Chief of Staff'],
        [null],
    ]) {
        agent.chiefOfStaffScope = scope;
        sidebar.render();
        assert.equal(sidebar._agentRows.get(agent.id), row, 'the row is patched in place');
        assert.equal(row.dataset.cosScope, scope ?? undefined);
        assert.equal(chief.parentNode, scope ? info : null);
        if (scope) {
            assert.equal(chief.textContent, badge);
            assert.ok(chief.classList.contains('cv-cos-badge'));
            assert.ok(row._sidebarRefs.tip.includes(title));
            assert.ok(select.getAttribute('aria-label').includes(title));
        } else {
            assert.doesNotMatch(select.getAttribute('aria-label'), /Chief of Staff/);
        }
    }
    const other = sidebar._agentRows.get('other');
    assert.equal(other.dataset.cosScope, undefined);
    assert.equal(other._sidebarRefs.chief.parentNode, null);
});

test('a Dashboard card follows live rank changes in its row, call card and kid strip', (t) => {
    const elements = {
        dashboardGrid: new TestElement('div'),
        dashboardAttentionQueue: new TestElement('div'),
        dashboardEmpty: new TestElement('div'),
    };
    new TestElement('div').append(...Object.values(elements));
    let dash;
    installDom(t, elements, () => dash?.destroy());

    const world = new World();
    const agent = makeAgent(null);
    const asking = makeAgent('global', { id: 'asking', name: 'Asker', status: AgentStatus.WAITING_ON_USER });
    const child = makeAgent('project', { id: 'kid', name: 'Deputy', parentSessionId: agent.id });
    for (const each of [agent, asking, child]) world.addAgent(each);
    dash = new DashboardRenderer(world);
    dash.active = true;
    dash.render();
    const card = dash.cards.get(agent.id);
    const { cosBadge, select, kids } = card._elements;

    const avatarSignatures = new Set();
    for (const [scope, badge, title] of [
        [null],
        ['project', 'PROJECT CoS', 'Project Chief of Staff'],
        ['global', 'GLOBAL CoS', 'Global Chief of Staff'],
        [null],
    ]) {
        agent.chiefOfStaffScope = scope;
        dash.render();
        assert.equal(dash.cards.get(agent.id), card);
        assert.equal(card.dataset.cosScope, scope ?? undefined);
        assert.equal(cosBadge.hidden, !scope);
        assert.equal(cosBadge.textContent, badge || '');
        assert.equal(cosBadge.title, title || '');
        assert.equal(select.getAttribute('aria-label').includes(title || 'Chief of Staff'), Boolean(scope));
        avatarSignatures.add(card._avatarSignature);
    }
    assert.equal(avatarSignatures.size, 3, 'the niche portrait repaints per rank');
    agent.chiefOfStaffScope = 'project';
    for (const [repo] of REPO_BODIES) {
        agent.repoRoot = `/git/${repo}`;
        dash.render();
        avatarSignatures.add(card._avatarSignature);
    }
    assert.equal(avatarSignatures.size, 6, 'the niche portrait also follows repository changes');

    const callBadge = dash.cards.get(asking.id)._elements.call.meta.querySelector('.cv-cos-badge');
    assert.equal(callBadge.textContent, 'GLOBAL CoS');
    assert.equal(callBadge.dataset.cosScope, 'global');

    const kidDetail = () => kids.querySelector('.dash-card__kid-detail').textContent;
    assert.match(kidDetail(), /^Project CoS · /);
    child.chiefOfStaffScope = null;
    dash.render();
    assert.doesNotMatch(kidDetail(), /CoS/);
});

test('the inspector header spells the rank out under the name', (t) => {
    installDom(t, {});
    const ident = new TestElement('div');
    const nameRow = new TestElement('div');
    const name = new TestElement('span');
    const statusLine = new TestElement('div');
    nameRow.append(name);
    ident.append(nameRow, statusLine);
    const panel = Object.assign(Object.create(ActivityPanel.prototype), { dom: { panelAgentName: name } });
    const update = scope => panel._updateChiefOfStaffBadge(scope === undefined ? null : makeAgent(scope));

    update(null);
    assert.deepEqual(ident.children, [nameRow, statusLine]);
    update('global');
    const badge = ident.children[1];
    assert.deepEqual(ident.children, [nameRow, badge, statusLine]);
    assert.equal(badge.textContent, 'Global Chief of Staff');
    assert.equal(badge.dataset.cosScope, 'global');
    update('project');
    assert.deepEqual(ident.children, [nameRow, badge, statusLine], 'one badge, patched in place');
    assert.equal(badge.textContent, 'Project Chief of Staff');
    assert.equal(badge.dataset.cosScope, 'project');
    // A building selection or a closed panel clears it.
    update(undefined);
    assert.deepEqual(ident.children, [nameRow, statusLine]);
});
