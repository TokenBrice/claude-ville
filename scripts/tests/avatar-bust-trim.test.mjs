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
