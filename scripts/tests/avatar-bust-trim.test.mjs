import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import test from 'node:test';
import yaml from 'js-yaml';
import { PNG } from 'pngjs';
import { agentPaletteVariant, applyPaletteSwap, paletteSwapColors } from '../../claudeville/src/domain/utils/PaletteSwap.js';
import { paletteIdentity } from '../../claudeville/src/presentation/character-mode/AgentLayerRecords.js';
import { Compositor } from '../../claudeville/src/presentation/character-mode/Compositor.js';
import { AvatarCanvas, resolveBustFaceWindow } from '../../claudeville/src/presentation/shared/AvatarCanvas.js';
import { agentTrimAccent } from '../../claudeville/src/presentation/shared/TeamColor.js';

const require = createRequire(import.meta.url);
const portrait = require('../../claudeville/services/portraitRenderer.js');

const sprites = new URL('../../claudeville/assets/sprites/', import.meta.url);
const manifest = yaml.load(fs.readFileSync(new URL('manifest.yaml', sprites), 'utf8'));
const patched = new Set([
    'claude.fable', 'claude.fable.b', 'claude.haiku', 'claude.mythos', 'claude.opus.b',
    'deepseek.flash.high', 'deepseek.pro',
    'gemini.flash', 'gemini.hydrogen.b', 'grok.base', 'kimi.base', 'zai.glm.b',
].map(name => 'agent.' + name));

function installBustCanvas(t) {
    const compositor = new Compositor({ palettes: manifest.palettes });
    const previous = globalThis.document;
    globalThis.document = {
        createElement() {
            return {
                getContext() { return this; },
                drawImage(png) { this.data = new Uint8ClampedArray(png.data); },
                getImageData() { return { data: this.data }; },
                putImageData(img) { this.data = img.data; },
            };
        },
    };
    t.after(() => {
        compositor.dispose();
        if (previous === undefined) delete globalThis.document;
        else globalThis.document = previous;
    });
}

function recolor(entry, image, path, agent) {
    const identity = { paletteKey: entry.palette_layer };
    return AvatarCanvas.prototype._recoloredBust.call({ agent }, image, path, identity, entry.id, entry.paletteSource);
}

test('only sparse trim gains garment pixels in all three expressions, including the dashboard crop', t => {
    installBustCanvas(t);
    const { sx, sy, sw, sh } = resolveBustFaceWindow(64, 64, 44, 40);
    for (const entry of manifest.characters) {
        const provider = entry.palette_layer;
        const agent = { id: 'ledger', model: entry.id, provider, agentColor: 'cyan', teamName: 'crew' };
        const variant = agentPaletteVariant(agent.id, agent.model, provider);
        const accent = agentTrimAccent(agent);
        const ramp = manifest.palettes[provider].trim;
        const { trim } = paletteIdentity(entry.id, variant, accent, ramp);
        const source = variant ? entry.paletteSource : { trim: entry.paletteSource?.trim };
        const colors = paletteSwapColors(source, ramp, variant, accent);
        for (const path of [entry.portrait, entry.portraitAlert, entry.portraitCelebrate].filter(Boolean)) {
            const image = PNG.sync.read(fs.readFileSync(new URL(path, sprites)));
            const baseline = new Uint8ClampedArray(image.data);
            applyPaletteSwap(baseline, variant, colors);
            const { data } = recolor(entry, image, path, agent);
            const result = portrait.renderSpritePortrait({ spriteId: entry.id, variant, paletteKey: provider,
                agentColor: agent.agentColor, expression: path === entry.portraitAlert ? 'alert'
                    : path === entry.portraitCelebrate ? 'celebrate' : 'default' });
            assert.deepEqual(PNG.sync.read(result.png).data, Buffer.from(data), path);
            let changed = 0;
            let inNiche = 0;
            // Each possible nearest-neighbour sample in a 2x2 block should
            // retain some piping when the sidebar displays the bust at 32px.
            const sidebarSamples = new Set();
            for (let i = 0; i < data.length; i += 4) {
                if (data[i] === baseline[i] && data[i + 1] === baseline[i + 1]
                    && data[i + 2] === baseline[i + 2] && data[i + 3] === baseline[i + 3]) continue;
                const x = (i / 4) % 64;
                const y = Math.floor(i / 256);
                assert.ok(y >= 35 && baseline[i + 3] === 255, path);
                assert.deepEqual([...data.slice(i, i + 4)], [...trim, 255], path);
                changed++;
                sidebarSamples.add((x % 2) + 2 * (y % 2));
                if (x >= sx && x < sx + sw && y >= sy && y < sy + sh) inNiche++;
            }
            if (patched.has(entry.id)) {
                assert.equal(sidebarSamples.size, 4, path);
                assert.ok(changed <= 32 && inNiche >= 6, `${path} changed ${changed}, visible ${inNiche}`);
            } else {
                assert.equal(changed, 0, path);
            }
        }
    }
});

test('same-model sessions keep their world trim across cached draws, team and harness overrides', t => {
    installBustCanvas(t);
    const entry = manifest.characters.find(e => e.id === 'agent.kimi.base');
    const image = PNG.sync.read(fs.readFileSync(new URL(entry.portrait, sprites)));
    const ramp = manifest.palettes.kimi.trim;
    const seen = new Set();
    for (const fields of [{ id: 'a' }, { id: 'b' }, { id: 'a', teamName: 'crew' },
        { id: 'a', teamName: 'crew', agentColor: 'red' }]) {
        const agent = { model: 'kimi', provider: 'kimi', ...fields };
        const variant = agentPaletteVariant(agent.id, agent.model, agent.provider);
        const { trim } = paletteIdentity(entry.id, variant, agentTrimAccent(agent), ramp);
        const canvas = recolor(entry, image, entry.portrait, agent);
        assert.equal(recolor(entry, image, entry.portrait, agent), canvas);
        const pixel = (44 * 64 + 28) * 4;
        assert.deepEqual([...canvas.data.slice(pixel, pixel + 3)], trim);
        seen.add(trim.join());
    }
    assert.equal(seen.size, 4);
});

test('fallback paints a crisp pixel hooded silhouette tinted by provider and team without vector strokes', t => {
    const prevDoc = globalThis.document;
    const prevImage = globalThis.Image;
    const calls = [];
    globalThis.Image = class {
        constructor() {
            this.complete = false;
            this.naturalWidth = 0;
        }
        set src(v) { this._src = v; }
        get src() { return this._src; }
    };
    globalThis.document = {
        createElement() {
            const canvas = {
                width: 0,
                height: 0,
                style: {},
                getContext() {
                    return {
                        imageSmoothingEnabled: true,
                        fillStyle: '',
                        clearRect(x, y, w, h) { calls.push({ op: 'clearRect', x, y, w, h }); },
                        fillRect(x, y, w, h) { calls.push({ op: 'fillRect', x, y, w, h, fill: this.fillStyle }); },
                        arc() { calls.push({ op: 'arc' }); },
                        ellipse() { calls.push({ op: 'ellipse' }); },
                        stroke() { calls.push({ op: 'stroke' }); },
                    };
                },
            };
            return canvas;
        },
    };
    t.after(() => {
        if (prevDoc === undefined) delete globalThis.document;
        else globalThis.document = prevDoc;
        if (prevImage === undefined) delete globalThis.Image;
        else globalThis.Image = prevImage;
    });

    for (const size of ['chip', 'niche', 'nicheRoomy', 'hero', 'sheet']) {
        calls.length = 0;
        const avatar = new AvatarCanvas({ id: `s-${size}`, provider: 'claude', model: 'claude-sonnet-4-6' }, size);
        t.after(() => avatar.destroy());
        const rects = calls.filter(c => c.op === 'fillRect');
        assert.ok(rects.length > 0, `${size} paints silhouette rects`);
        assert.equal(calls.some(c => c.op === 'arc' || c.op === 'ellipse' || c.op === 'stroke'), false,
            `${size} fallback uses pixel rects only`);
        const w = avatar.canvas.width;
        const h = avatar.canvas.height;
        for (const r of rects) {
            assert.ok(Number.isInteger(r.x) && Number.isInteger(r.y) && Number.isInteger(r.w) && Number.isInteger(r.h),
                `${size} coordinates stay on the integer pixel grid`);
            assert.ok(r.x >= 0 && r.y >= 0 && r.x + r.w <= w && r.y + r.h <= h,
                `${size} stays inside canvas bounds`);
            assert.match(r.fill, /^#[0-9a-f]{6}$/i, `${size} fillStyle is a valid hex color`);
        }
        assert.equal(Math.max(...rects.map(r => r.y + r.h)), h, `${size} bust sits flush on the bottom edge`);

        // Unchanged identity skips redundant repaints.
        const countBefore = calls.length;
        avatar.draw();
        assert.equal(calls.length, countBefore, `${size} cached draw is a no-op`);
    }

    // Distinct providers produce distinct palette fills, and team trim invalidates & tints the collar.
    const paletteFor = (agent) => {
        calls.length = 0;
        const av = new AvatarCanvas(agent, 'niche');
        const colors = new Set(calls.filter(c => c.op === 'fillRect').map(c => c.fill.toLowerCase()));
        av.destroy();
        return colors;
    };
    const claudeColors = paletteFor({ id: 'p-claude', provider: 'claude', model: 'claude-sonnet-4-6' });
    const codexColors = paletteFor({ id: 'p-codex', provider: 'codex', model: 'gpt-5.4' });
    const unknownColors = paletteFor({ id: 'p-unknown', provider: 'unknown' });
    assert.notDeepEqual(claudeColors, codexColors, 'provider palettes tint distinct cloaks');
    assert.ok(unknownColors.size >= 4, 'unknown provider without appearance still paints a shaded silhouette');

    const agent = { id: 'p-team', provider: 'claude', model: 'claude-sonnet-4-6' };
    calls.length = 0;
    const teamAvatar = new AvatarCanvas(agent, 'niche');
    t.after(() => teamAvatar.destroy());
    const soloColors = new Set(calls.filter(c => c.op === 'fillRect').map(c => c.fill.toLowerCase()));
    calls.length = 0;
    agent.agentColor = 'cyan';
    teamAvatar.draw();
    const teamColors = new Set(calls.filter(c => c.op === 'fillRect').map(c => c.fill.toLowerCase()));
    assert.ok(teamColors.size > 0, 'team/harness color change triggers a repaint');
    assert.notDeepEqual(teamColors, soloColors, 'team/harness accent tints the silhouette collar');
});

test('AvatarCanvas handles null/undefined agents safely and never leaks into AVATAR_CANVASES if initial draw throws', t => {
    const prevDoc = globalThis.document;
    const prevImage = globalThis.Image;
    let returnNullContext = false;
    const calls = [];
    globalThis.Image = class {
        constructor() {
            this.complete = false;
            this.naturalWidth = 0;
        }
        set src(v) { this._src = v; }
        get src() { return this._src; }
    };
    globalThis.document = {
        createElement() {
            return {
                width: 0,
                height: 0,
                style: {},
                getContext() {
                    if (returnNullContext) return null;
                    return {
                        imageSmoothingEnabled: true,
                        fillStyle: '',
                        clearRect(x, y, w, h) { calls.push({ op: 'clearRect', x, y, w, h }); },
                        fillRect(x, y, w, h) { calls.push({ op: 'fillRect', x, y, w, h, fill: this.fillStyle }); },
                    };
                },
            };
        },
    };
    t.after(() => {
        if (prevDoc === undefined) delete globalThis.document;
        else globalThis.document = prevDoc;
        if (prevImage === undefined) delete globalThis.Image;
        else globalThis.Image = prevImage;
    });

    // 1) null and undefined agents construct cleanly, paint fallback silhouette, and compute auraColor().
    for (const missingAgent of [null, undefined]) {
        calls.length = 0;
        const av = new AvatarCanvas(missingAgent, 'hero');
        t.after(() => av.destroy());
        assert.ok(calls.some(c => c.op === 'fillRect'), `${String(missingAgent)} paints fallback silhouette`);
        assert.equal(av.auraColor(), '#d6a951');
    }

    // 2) If initial draw() throws (e.g. null 2D context), no listener or AVATAR_CANVASES entry leaks.
    assert.equal(Compositor.shared(), null);
    const listenersBefore = Compositor._sharedListeners.length;
    returnNullContext = true;
    assert.throws(() => new AvatarCanvas(null, 'niche'));
    returnNullContext = false;
    assert.equal(
        Compositor._sharedListeners.length,
        listenersBefore,
        'failed AvatarCanvas constructor does not register a shared Compositor listener',
    );
    // Registering a shared Compositor afterwards must not invoke redraw() on the failed instance.
    const compositor = new Compositor({ palettes: manifest.palettes });
    t.after(() => compositor.dispose());
});
