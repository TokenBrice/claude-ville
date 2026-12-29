import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { PNG } from 'pngjs';

import {
    portraitExpressionForAgent,
    resolveBustFaceWindow,
} from '../../claudeville/src/presentation/shared/AvatarCanvas.js';
import { ChroniclePanel, buildChronicleDayMilestones } from '../../claudeville/src/presentation/shared/ChroniclePanel.js';
import {
    ChronicleIlluminatorDrawer,
    ILLUMINATOR_DETAIL_MODE_STORAGE_KEY,
} from '../../claudeville/src/presentation/shared/ChronicleIlluminatorDrawer.js';
import {
    TAPESTRY_BANDS,
    renderChronicleTapestry,
} from '../../claudeville/src/presentation/shared/ChronicleTapestry.js';
import {
    buildFleetCardModel,
    resolveFleetShipClass,
} from '../../claudeville/src/presentation/shared/HarborFleetCard.js';
import {
    EMPTY_VILLAGE_VIGNETTE_PATH,
    EVENSONG_EMBLEM_PATH,
    HARBOR_EMBLEM_CLASSES,
    MILESTONE_SEAL_KEYS,
    PROVIDER_CREST_KEYS,
    UI_FRAME_PATHS,
    harborEmblemPath,
    milestoneSealPath,
    providerCrestPath,
} from '../../claudeville/src/presentation/shared/UiAssets.js';
import {
    POSTCARD_BORDERS,
    WOODCUT_MAT_PX,
    composePostcard,
    postcardBandHeight,
    postcardMatThickness,
    recordLivingPostcard,
} from '../../claudeville/src/presentation/character-mode/Postcard.js';
import { MiniElement, installFolioGlobals } from './support/dashboard-folio-dom.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const UI_ASSETS_ROOT = path.join(REPO_ROOT, 'claudeville', 'assets', 'ui');

function assertBinaryPng(relPath, expectedW, expectedH) {
    const absPath = path.join(REPO_ROOT, 'claudeville', relPath);
    assert.ok(fs.existsSync(absPath), `missing UI PNG: ${relPath}`);
    const png = PNG.sync.read(fs.readFileSync(absPath));
    assert.equal(png.width, expectedW, `${relPath} width`);
    assert.equal(png.height, expectedH, `${relPath} height`);
    let opaque = 0;
    for (let i = 3; i < png.data.length; i += 4) {
        const a = png.data[i];
        assert.ok(a === 0 || a === 255, `${relPath} must use binary alpha (got ${a})`);
        if (a === 255) opaque++;
    }
    assert.ok(opaque >= 64, `${relPath} must have opaque art pixels`);
    return png;
}

test('Phase 6 UI art assets exist under assets/ui/ with exact sizes and binary alpha', () => {
    // 9 x 64x64 Harbor Ship-Class Medallions
    assert.equal(HARBOR_EMBLEM_CLASSES.length, 9);
    for (const cls of HARBOR_EMBLEM_CLASSES) {
        assertBinaryPng(harborEmblemPath(cls), 64, 64);
    }

    // 10 x 32x32 Provider Guild Heraldic Crests
    const distinctProviders = new Set(Object.values(PROVIDER_CREST_KEYS));
    assert.equal(distinctProviders.size, 10);
    for (const provider of distinctProviders) {
        assertBinaryPng(providerCrestPath(provider), 32, 32);
    }
    assert.equal(providerCrestPath('glm'), 'assets/ui/providers/zai.png');

    // 4 x 32x32 Carved Frame Ornaments & Wax Seal
    for (const rel of Object.values(UI_FRAME_PATHS)) {
        assertBinaryPng(rel, 32, 32);
    }

    // 5 x 64x64 Chronicle Milestone Seals
    assert.equal(MILESTONE_SEAL_KEYS.length, 5);
    for (const key of MILESTONE_SEAL_KEYS) {
        assertBinaryPng(milestoneSealPath(key), 64, 64);
    }

    // Evensong Emblem (32x32) & Quiet Village Gate Vignette (160x96)
    assertBinaryPng(EVENSONG_EMBLEM_PATH, 32, 32);
    assertBinaryPng(EMPTY_VILLAGE_VIGNETTE_PATH, 160, 96);

    // Upgraded 15x15 9-slice walnut chrome kit + untouched 9x9 well.png
    for (const name of ['walnut.png', 'bg2.png', 'attn.png', 'attn-error.png', 'attn-limit.png', 'walnut-ornate.png']) {
        assertBinaryPng(path.join('assets/ui', name), 15, 15);
    }
    assertBinaryPng('assets/ui/well.png', 9, 9);
    assert.ok(fs.existsSync(UI_ASSETS_ROOT));
});

test('AvatarCanvas reactive expressions and centered integer face windows for niche and chip slots', () => {
    assert.equal(portraitExpressionForAgent({ status: 'waiting_on_user' }), 'alert');
    assert.equal(portraitExpressionForAgent({ status: 'errored' }), 'alert');
    assert.equal(portraitExpressionForAgent({ status: 'working' }), 'default');
    assert.equal(portraitExpressionForAgent({ status: 'completed' }), 'celebrate');
    assert.equal(portraitExpressionForAgent({ status: 'working', action: 'celebrate' }), 'celebrate');
    assert.equal(portraitExpressionForAgent({ status: 'working', mood: { type: 'proud', intensity: 0.7 } }), 'celebrate');
    assert.equal(portraitExpressionForAgent({ status: 'working', mood: { type: 'proud', intensity: 0 } }), 'default');
    assert.equal(portraitExpressionForAgent({ status: 'working', celebrating: true }), 'celebrate');
    assert.equal(portraitExpressionForAgent({ status: 'idle', celebrateUntil: 5000 }, 4000), 'celebrate');
    assert.equal(portraitExpressionForAgent({ status: 'idle', celebrateUntil: 5000 }, 6000), 'default');

    // Compact niche (44x40) and chip (26x26) windows inside a 64x64 NB3 bust
    const niche = resolveBustFaceWindow(64, 64, 44, 40);
    assert.deepEqual(niche, { sx: 10, sy: 10, sw: 44, sh: 40 });
    assert.ok(niche.sx >= 0 && niche.sx + niche.sw <= 64);
    assert.ok(niche.sy >= 0 && niche.sy + niche.sh <= 64);

    const chip = resolveBustFaceWindow(64, 64, 26, 26);
    assert.deepEqual(chip, { sx: 19, sy: 15, sw: 26, sh: 26 });
    assert.ok(chip.sx >= 0 && chip.sx + chip.sw <= 64);
    assert.ok(chip.sy >= 0 && chip.sy + chip.sh <= 64);
});

test('HarborFleetCard resolves all 9 ship classes cleanly', () => {
    assert.equal(resolveFleetShipClass({ prShip: true }), 'pr-cutter');
    assert.equal(resolveFleetShipClass({ releaseSail: true }), 'release-sloop');
    assert.equal(resolveFleetShipClass({ tierKey: 'dreadnought' }), 'dreadnought');
    assert.equal(resolveFleetShipClass({ departTierKey: 'galleon' }), 'galleon');
    assert.equal(resolveFleetShipClass({ departTierKey: 'stack20' }), 'flagship');
    assert.equal(resolveFleetShipClass(null, { total: 1 }), 'skiff');
    assert.equal(resolveFleetShipClass(null, { total: 2 }), 'cutter');
    assert.equal(resolveFleetShipClass(null, { total: 3 }), 'sloop');
    assert.equal(resolveFleetShipClass(null, { total: 4 }), 'brigantine');
    assert.equal(resolveFleetShipClass(null, { total: 6 }), 'galleon');
    assert.equal(resolveFleetShipClass(null, { total: 8 }), 'dreadnought');
    assert.equal(resolveFleetShipClass(null, { total: 12 }), 'flagship');

    const model = buildFleetCardModel(
        {
            ships: [
                { id: 'r1', project: '/w/cv', branch: 'main', status: 'departing', releaseSail: true, eventTime: 100 },
            ],
        },
        { project: '/w/cv', shipId: 'r1' },
    );
    assert.equal(model.shipClass, 'release-sloop');
});

test('ChroniclePanel day milestone seals detect all 5 earned seals', () => {
    const events = [
        { kind: 'commit', ts: new Date(2026, 10, 19, 10, 0).getTime() },
        { kind: 'push', ts: new Date(2026, 10, 19, 11, 0).getTime() },
        { kind: 'release', ts: new Date(2026, 10, 19, 12, 0).getTime() },
        { kind: 'mended', ts: new Date(2026, 10, 19, 14, 0).getTime() },
        { kind: 'completed', ts: new Date(2026, 10, 19, 23, 30).getTime() },
    ];
    const seals = buildChronicleDayMilestones(events, null);
    assert.deepEqual(
        seals.map(s => s.key),
        ['keel-laid', 'maiden-voyage', 'release-crown', 'mended', 'long-night'],
    );
    assert.deepEqual(buildChronicleDayMilestones([], null), []);
});

test('Illuminate Day and Release disclose the personalized default and point to Strict Zero-PII', (t) => {
    installFolioGlobals(t, {
        Node: MiniElement,
        document: {
            createElement: tag => new MiniElement(tag),
            createTextNode: textContent => ({ nodeType: 3, textContent }),
        },
    });
    const panel = new ChroniclePanel({ fetchImpl: null });
    const dateKey = '2026-11-19';
    function assertDisclosure(copy) {
        assert.match(copy, /Personalized Day \(default\)/);
        assert.match(copy, /Paint Plate sends Gemini/);
        assert.match(copy, /date.*project and villager names.*sanitized commit and release themes.*milestones.*character portraits.*optional note/);
        assert.match(copy, /Choose Strict Zero-PII/);
        assert.doesNotMatch(copy, /local zero-PII/i);
    }
    for (const hasRelease of [false, true]) {
        const picker = panel._datePicker(dateKey, null, false, { hasRelease });
        const button = picker.querySelector('.chronicle__illuminate-button');
        assert.equal(button.textContent, hasRelease ? 'Illuminate Release' : 'Illuminate Day');
        assertDisclosure(button.title);
        assert.match(button.title, /Strict Zero-PII in the drawer/);
    }

    const drawer = panel._illuminator.createDrawer({ dateKey, events: [], summary: {} });
    panel._illuminator.toggle(null, dateKey);
    const selectedMode = () => drawer.querySelector('.chronicle__illuminator-mode-pill--active').textContent;
    const privacy = () => drawer.querySelector('.chronicle__illuminator-privacy').textContent;
    assert.equal(selectedMode(), 'Personalized Day');
    assertDisclosure(privacy());
    drawer.querySelector('[data-illuminator-mode="symbolic"]').click();
    assert.equal(selectedMode(), 'Strict Zero-PII');
    assert.match(privacy(), /Strict Zero-PII.*Gemini.*symbolic scene.*omits.*project and villager names.*themes.*note/);
});

test('ChronicleIlluminatorDrawer persists Strict Zero-PII mode across reloads via SafeStorage', (t) => {
    const store = new Map();
    const fakeStorage = {
        getItem: (k) => (store.has(k) ? store.get(k) : null),
        setItem: (k, v) => { store.set(k, String(v)); },
    };
    installFolioGlobals(t, {
        Node: MiniElement,
        window: { localStorage: fakeStorage },
        document: {
            createElement: tag => new MiniElement(tag),
            createTextNode: textContent => ({ nodeType: 3, textContent }),
        },
    });
    const dateKey = '2026-11-19';
    const context = { dateKey, events: [], summary: {} };

    // 1) First run defaults to personalized without writing to storage.
    const first = new ChronicleIlluminatorDrawer({ fetchImpl: null });
    assert.equal(first.detailMode, 'personalized');
    assert.equal(store.has(ILLUMINATOR_DETAIL_MODE_STORAGE_KEY), false);

    const firstEl = first.createDrawer(context);
    first.toggle(null, dateKey);
    firstEl.querySelector('[data-illuminator-mode="symbolic"]').click();
    assert.equal(first.detailMode, 'symbolic');
    assert.equal(store.get(ILLUMINATOR_DETAIL_MODE_STORAGE_KEY), 'symbolic');

    // 2) Reloading restores Strict Zero-PII mode and omits the personalized note input.
    const reloaded = new ChronicleIlluminatorDrawer({ fetchImpl: null });
    assert.equal(reloaded.detailMode, 'symbolic');
    const reloadedEl = reloaded.createDrawer(context);
    reloaded.toggle(null, dateKey);
    assert.equal(reloadedEl.querySelector('.chronicle__illuminator-mode-pill--active').textContent, 'Strict Zero-PII');
    assert.equal(reloadedEl.querySelector('.chronicle__illuminator-note-input'), null);

    // 3) Switching back to Personalized Day persists across the next reload.
    reloadedEl.querySelector('[data-illuminator-mode="personalized"]').click();
    assert.equal(store.get(ILLUMINATOR_DETAIL_MODE_STORAGE_KEY), 'personalized');
    const third = new ChronicleIlluminatorDrawer({ fetchImpl: null });
    assert.equal(third.detailMode, 'personalized');

    // 4) Invalid or prototype-named stored values safely fall back to personalized.
    for (const invalid of ['', 'bogus', 'toString', '__proto__']) {
        store.set(ILLUMINATOR_DETAIL_MODE_STORAGE_KEY, invalid);
        const drawer = new ChronicleIlluminatorDrawer({ fetchImpl: null });
        assert.equal(drawer.detailMode, 'personalized', `invalid value ${JSON.stringify(invalid)} defaults to personalized`);
    }

    // 5) Throwing storage never crashes construction or mode toggling.
    const throwingStorage = {
        getItem() { throw new Error('blocked'); },
        setItem() { throw new Error('quota'); },
    };
    const safe = new ChronicleIlluminatorDrawer({ fetchImpl: null, storage: throwingStorage });
    assert.equal(safe.detailMode, 'personalized');
    assert.equal(safe.setDetailMode('symbolic'), true);
    assert.equal(safe.detailMode, 'symbolic');
});

test('Postcard supports all 4 mat presets and stamps corner ornaments + wax seal cleanly', () => {
    assert.deepEqual([...POSTCARD_BORDERS], ['clean', 'woodcut', 'parchment', 'brass']);
    const fakeSurface = { width: 640, height: 360 };
    const fakeAssets = {
        woodcutCorner: { width: 32, height: 32, tag: 'woodcutCorner' },
        parchmentCorner: { width: 32, height: 32, tag: 'parchmentCorner' },
        brassCorner: { width: 32, height: 32, tag: 'brassCorner' },
        waxSeal: { width: 32, height: 32, tag: 'waxSeal' },
    };
    for (const border of ['woodcut', 'parchment', 'brass']) {
        const ops = [];
        const ctx = {
            imageSmoothingEnabled: true,
            fillStyle: '',
            font: '',
            textBaseline: 'alphabetic',
            textAlign: 'left',
            save: () => ops.push(['save']),
            restore: () => ops.push(['restore']),
            beginPath: () => ops.push(['beginPath']),
            rect: (...a) => ops.push(['rect', ...a]),
            clip: (...a) => ops.push(['clip', ...a]),
            translate: (...a) => ops.push(['translate', ...a]),
            scale: (...a) => ops.push(['scale', ...a]),
            clearRect: (...a) => ops.push(['clearRect', ...a]),
            fillRect: (...a) => ops.push(['fillRect', ...a]),
            drawImage: (img, ...a) => ops.push(['drawImage', img?.tag || 'surface', ...a]),
            fillText: (...a) => ops.push(['fillText', ...a]),
        };
        const canvas = { width: 0, height: 0, getContext: () => ctx };
        composePostcard({
            surfaces: [fakeSurface],
            width: 640,
            height: 360,
            caption: 'ClaudeVille · 19 Nov · 15:25 dusk · 2 villagers',
            unit: 1,
            crop: 'full',
            border,
            frameAssets: fakeAssets,
            targetCanvas: canvas,
        });
        const mat = postcardMatThickness(1);
        assert.equal(mat, WOODCUT_MAT_PX);
        assert.equal(canvas.width, 640 + mat * 2);
        assert.equal(canvas.height, 360 + postcardBandHeight(1) + mat * 2);
        const draws = ops.filter(op => op[0] === 'drawImage');
        assert.equal(draws[0][1], 'surface', `${border}: scene surface draws first`);
        assert.ok(draws.some(op => op[1] === `${border}Corner`), `${border}: corner ornament stamped`);
        assert.ok(ops.some(op => op[0] === 'clip' && op[1] === 'evenodd'), `${border}: corners clipped strictly to mat ring`);
        const sealDraw = draws.find(op => op[1] === 'waxSeal');
        assert.ok(sealDraw, `${border}: wax seal stamped`);
        assert.equal(sealDraw[8], 16, `${border}: wax seal drawn at exact 16*k integer scale`);
        assert.equal(sealDraw[9], 16, `${border}: wax seal drawn at exact 16*k integer scale`);
        assert.equal(ops.filter(op => op[0] === 'fillText').length, 1);
    }
});

test('Tapestry resolves deterministic 64x64 busts for historical days while staying zero-PII', async (t) => {
    installFolioGlobals(t, {
        window: Object.assign(new EventTarget(), {
            location: { origin: 'http://fixture.invalid' },
            __claudeVillePerf: {},
        }),
        document: Object.assign(new EventTarget(), { getElementById: () => null }),
    });
    const { buildTapestryCast, resolveTapestryCastBusts } = await import('../../claudeville/src/presentation/TapestryExport.js');
    const pastEvents = [
        { kind: 'commit', ts: new Date(2026, 10, 19, 10, 0).getTime(), agentId: 'hist-1', agentName: 'Ada', provider: 'claude', model: 'claude-opus-5-5' },
        { kind: 'push', ts: new Date(2026, 10, 19, 11, 0).getTime(), agentId: 'hist-2', agentName: 'Bram', provider: 'codex', model: 'gpt-5.5', effort: 'high' },
    ];
    const cast = buildTapestryCast({
        dateKey: '2026-11-19',
        todayKey: '2026-11-26',
        events: pastEvents,
        summary: { commits: 1, pushes: 1, villagers: 2 },
        agentSprites: new Map(),
    });
    assert.equal(cast.length, 2);
    assert.equal(cast[0].canvas, undefined);
    assert.ok(cast[0].spriteId && cast[1].spriteId);

    const resolved = await resolveTapestryCastBusts(cast, {
        resolveBust: async ({ spriteId, model, provider }) => ({
            width: 64,
            height: 64,
            tag: `bust:${spriteId || model || provider}`,
        }),
    });
    assert.ok(resolved.every(entry => entry.bust?.width === 64 && entry.bust?.height === 64));

    const draws = [];
    const textCalls = [];
    const ctx = {
        font: '',
        fillStyle: '',
        strokeStyle: '',
        textAlign: 'left',
        textBaseline: 'alphabetic',
        imageSmoothingEnabled: true,
        save() {},
        restore() {},
        translate() {},
        scale() {},
        fillRect() {},
        clearRect() {},
        drawImage(img, sx, sy, sw, sh, dx, dy, dw, dh) {
            draws.push({ tag: img?.tag || 'surface', dx, dy, dw, dh });
        },
        fillText(text, x, y) { textCalls.push({ text, x, y }); },
    };
    const canvas = { width: 1200, height: 1600, getContext: () => ctx };
    renderChronicleTapestry({
        dateKey: '2026-11-19',
        events: pastEvents,
        cast: resolved,
        frameAssets: {
            woodcutCorner: { width: 32, height: 32, tag: 'corner' },
            waxSeal: { width: 32, height: 32, tag: 'seal' },
        },
        canvas,
    });
    const castDraws = draws.filter(d => d.dy >= TAPESTRY_BANDS.cast.y);
    assert.equal(castDraws.length, 2);
    assert.ok(castDraws.every(d => d.dw === 64 && d.dh === 64));
    const cornerDraws = draws.filter(d => d.tag === 'corner');
    const sealDraws = draws.filter(d => d.tag === 'seal');
    assert.equal(cornerDraws.length, 4);
    assert.ok(cornerDraws.every(d => d.dw === 64 && d.dh === 64), 'Tapestry corners draw at exact 2x (64px)');
    assert.equal(sealDraws.length, 2);
    assert.ok(sealDraws.every(d => d.dw === 64 && d.dh === 64), 'Tapestry wax seals draw at exact 2x (64px)');
    assert.equal(textCalls.length, 13);
    assert.equal(textCalls.some(c => /Ada|Bram|claude-opus|gpt-5/i.test(c.text)), false);
});

test('frame-kit.css tiles textured 15x15 9-slice edges with repeat and only stretches uniform edges', () => {
    const css = fs.readFileSync(path.join(REPO_ROOT, 'claudeville', 'css', 'frame-kit.css'), 'utf8');
    const ruleRe = /border-image:\s*url\("\.\.\/assets\/ui\/([^"]+)"\)\s+(\d+)\s+fill\s*\/\s*\d+px\s*\/\s*0\s+(stretch|repeat|round)\s*;/g;
    const matched = [...css.matchAll(ruleRe)];
    assert.ok(matched.length >= 6, 'expected 9-slice border-image rules in frame-kit.css');
    for (const [, fileName, sliceStr, repeatMode] of matched) {
        const slice = Number(sliceStr);
        const png = PNG.sync.read(fs.readFileSync(path.join(UI_ASSETS_ROOT, fileName)));
        const hasUniformEdges = (() => {
            // Check top/bottom middle strips (cols slice..w-slice-1) along each edge row.
            for (const row of [0, slice - 1, png.height - slice, png.height - 1]) {
                const baseIdx = (row * png.width + slice) * 4;
                for (let x = slice + 1; x < png.width - slice; x++) {
                    const idx = (row * png.width + x) * 4;
                    for (let c = 0; c < 4; c++) {
                        if (png.data[idx + c] !== png.data[baseIdx + c]) return false;
                    }
                }
            }
            return true;
        })();
        if (repeatMode === 'stretch') {
            assert.equal(hasUniformEdges, true, `${fileName} uses stretch but has non-uniform edge texels`);
        }
    }
});

test('CSS UI art slots keep integer multiples of authored PNG dimensions', () => {
    const modalCss = fs.readFileSync(path.join(REPO_ROOT, 'claudeville', 'css', 'modal.css'), 'utf8');
    const topbarCss = fs.readFileSync(path.join(REPO_ROOT, 'claudeville', 'css', 'topbar.css'), 'utf8');
    const mobileCss = fs.readFileSync(path.join(REPO_ROOT, 'claudeville', 'css', 'mobile.css'), 'utf8');
    assert.match(modalCss, /\.chronicle__milestone-seal\s*\{[^}]*width:\s*64px;[^}]*height:\s*64px;/s);
    assert.match(topbarCss, /\.topbar__sound-emblem\s*\{[^}]*width:\s*32px;[^}]*height:\s*32px;/s);
    assert.match(mobileCss, /\.harbor-fleet-card__emblem\s*\{[^}]*width:\s*64px;[^}]*height:\s*64px;/s);
});

test('recordLivingPostcard awaits loadFrameAssets before frame 0 on framed borders', async () => {
    const draws = [];
    let loadCalls = 0;
    const fakeAssets = {
        woodcutCorner: { width: 32, height: 32, tag: 'woodcutCorner' },
        waxSeal: { width: 32, height: 32, tag: 'waxSeal' },
    };
    const ctx = {
        imageSmoothingEnabled: true,
        fillStyle: '',
        font: '',
        textBaseline: 'alphabetic',
        textAlign: 'left',
        save() {},
        restore() {},
        beginPath() {},
        rect() {},
        clip() {},
        translate() {},
        scale() {},
        clearRect() {},
        fillRect() {},
        drawImage(img) { draws.push(img?.tag || 'surface'); },
        fillText() {},
    };
    const composeCanvas = {
        width: 0,
        height: 0,
        getContext: () => ctx,
        captureStream: () => ({ getTracks: () => [{ stop() {} }] }),
    };
    class FakeRecorder {
        constructor() { this._handlers = new Map(); }
        addEventListener(type, fn) { this._handlers.set(type, fn); }
        start() {}
        stop() {
            this._handlers.get('dataavailable')?.({ data: new Uint8Array([1, 2, 3]) });
            this._handlers.get('stop')?.();
        }
    }
    FakeRecorder.isTypeSupported = () => true;
    const renderer = {
        canvas: { width: 320, height: 180, tag: 'scene' },
        fxCanvas: null,
        overlayCanvas: null,
        agentSprites: new Map([['a1', {}]]),
        _lastAtmosphere: { effectiveDate: new Date(2026, 10, 19, 15, 25), phase: 'dusk' },
        renderNow() { return true; },
    };
    let clock = 0;
    const result = await recordLivingPostcard(renderer, {
        durationMs: 100,
        fps: 20,
        border: 'woodcut',
        save: false,
        loadFrameAssets: async () => {
            loadCalls += 1;
            return fakeAssets;
        },
        documentRef: { createElement: () => composeCanvas },
        MediaRecorderCtor: FakeRecorder,
        now: () => clock,
        scheduleFrame: (cb) => {
            clock += 60;
            return setTimeout(cb, 0);
        },
    });
    assert.equal(result.ok, true);
    assert.equal(loadCalls, 1, 'awaited loadFrameAssets once before frame 0');
    assert.ok(draws.includes('woodcutCorner'), 'frame 0+ stamped corner ornament PNG');
    assert.ok(draws.includes('waxSeal'), 'frame 0+ stamped wax seal PNG');
});
