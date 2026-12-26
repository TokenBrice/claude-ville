import { avatarIdleCell } from '../character-mode/AgentLayerRecords.js';
/**
 * Mini character avatar canvas for the dashboard
 * Static recreation of AgentSprite drawing logic
 */
import { getModelVisualIdentity, providerPaletteKey } from './ModelVisualIdentity.js';
import { agentTrimAccent } from './TeamColor.js';
import { applyPaletteSwap, paletteSwapColors, robeShifts, variantIndex } from '../../domain/utils/PaletteSwap.js';
import { Compositor, agentPaletteVariant, resolveHeadAccessory } from '../character-mode/Compositor.js';

let SPRITE_METADATA_PROMISE = null;
let SPRITE_ASSET_VERSION = '2026-04-26-visual-revamp'; // overwritten asynchronously on first load
// Portrait entries resolved from the manifest: spriteId -> { crop, bust, alert, celebrate, face, paletteSource }.
let PORTRAIT_ENTRIES = new Map();
let MANIFEST_PALETTES = {};
const AVATAR_CANVASES = new Set();
const RECOLORED_BUST_CACHE = new Map();
const RECOLORED_BUST_CACHE_LIMIT = 128;

/** Resolve the reactive portrait expression for an agent (`'alert' | 'celebrate' | 'default'`). */
export function portraitExpressionForAgent(agent, now = Date.now()) {
    if (!agent || typeof agent !== 'object') return 'default';
    const explicit = String(agent.portraitExpression || agent.expression || '').trim().toLowerCase();
    if (explicit === 'alert' || explicit === 'celebrate') return explicit;
    const status = String(agent.status || '').trim().toLowerCase();
    if (status === 'waiting_on_user' || status === 'errored') return 'alert';
    const action = String(agent.action || '').trim().toLowerCase();
    const moodType = String(agent.mood?.type || '').trim().toLowerCase();
    const moodIntensity = Number(agent.mood?.intensity);
    const proud = moodType === 'proud' && (!Number.isFinite(moodIntensity) || moodIntensity > 0);
    if (status === 'completed' || action === 'celebrate' || proud || agent.celebrating === true || status === 'celebrating') {
        return 'celebrate';
    }
    const celebrateUntil = Number(agent.celebrateUntil);
    if (Number.isFinite(celebrateUntil) && celebrateUntil > now) return 'celebrate';
    return 'default';
}

/**
 * Centered, integer-aligned face window inside a 64x64 NB3 bust for compact
 * crisp slots (`niche` 44x40, `chip` 26x26). Anchors eyes in the upper-center
 * band (~42% of spare height) so tall hats/crowns never push the face out.
 */
export function resolveBustFaceWindow(bustWidth, bustHeight, boxWidth, boxHeight) {
    const bw = Math.max(1, Math.floor(Number(bustWidth) || 0));
    const bh = Math.max(1, Math.floor(Number(bustHeight) || 0));
    const sw = Math.min(bw, Math.max(1, Math.floor(Number(boxWidth) || bw)));
    const sh = Math.min(bh, Math.max(1, Math.floor(Number(boxHeight) || bh)));
    const sx = Math.max(0, Math.floor((bw - sw) / 2));
    const sy = Math.max(0, Math.min(bh - sh, Math.floor((bh - sh) * 0.42)));
    return { sx, sy, sw, sh };
}

function normalizeCrop(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const x = Number(raw.x);
    const y = Number(raw.y);
    const w = Number(raw.w);
    const h = Number(raw.h);
    if (![x, y, w, h].every(Number.isInteger)) return null;
    if (x < 0 || y < 0 || w <= 0 || h <= 0) return null;
    return { x, y, w, h };
}

// 9.9 — optional `portraitFace: { x, y }`: the face centre (cell-local pixels
// of the composed south idle frame) for characters whose crop anchors badly.
function normalizeFace(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const x = Number(raw.x);
    const y = Number(raw.y);
    if (![x, y].every(Number.isInteger) || x < 0 || y < 0) return null;
    return { x, y };
}

async function yamlParser() {
    if (globalThis.jsyaml?.load) return globalThis.jsyaml;
    await import('../../../vendor/js-yaml.min.js');
    return globalThis.jsyaml?.load ? globalThis.jsyaml : null;
}

// One manifest read serves both the asset version (cache-busting) and the
// per-character portrait metadata (2.6). A parse failure still yields the
// asset version, so avatars never lose their cache key over portrait data.
function loadSpriteMetadata() {
    if (!SPRITE_METADATA_PROMISE) {
        SPRITE_METADATA_PROMISE = (async () => {
            let text = '';
            try {
                text = await fetch('assets/sprites/manifest.yaml').then(r => r.text());
            } catch {
                return { assetVersion: 'unknown', portraits: new Map() };
            }
            const portraits = new Map();
            let palettes = {};
            let assetVersion = null;
            try {
                const manifest = (await yamlParser())?.load(text);
                assetVersion = manifest?.style?.assetVersion || null;
                if (manifest?.palettes && typeof manifest.palettes === 'object') {
                    palettes = manifest.palettes;
                }
                for (const entry of manifest?.characters || []) {
                    if (!entry?.id) continue;
                    const crop = normalizeCrop(entry.portraitCrop);
                    const bust = typeof entry.portrait === 'string' && entry.portrait ? entry.portrait : null;
                    const alert = typeof entry.portraitAlert === 'string' && entry.portraitAlert ? entry.portraitAlert : null;
                    const celebrate = typeof entry.portraitCelebrate === 'string' && entry.portraitCelebrate ? entry.portraitCelebrate : null;
                    const paletteSource = entry.paletteSource && typeof entry.paletteSource === 'object'
                        ? entry.paletteSource
                        : null;
                    if (crop || bust || alert || celebrate || paletteSource) {
                        portraits.set(entry.id, {
                            crop,
                            bust,
                            alert,
                            celebrate,
                            face: crop ? normalizeFace(entry.portraitFace) : null,
                            paletteSource,
                        });
                    }
                }
            } catch {
                // Manifest shape or parser unavailable: portraits stay empty
                // and every avatar keeps its full-body rendering.
            }
            if (!assetVersion) {
                const m = text.match(/^\s*assetVersion:\s*"([^"]+)"/m);
                assetVersion = m ? m[1] : 'unknown';
            }
            return { assetVersion, portraits, palettes };
        })();
    }
    return SPRITE_METADATA_PROMISE;
}

if (typeof document !== 'undefined') loadSpriteMetadata().then(({ assetVersion, portraits, palettes }) => {
    const previousVersion = SPRITE_ASSET_VERSION;
    SPRITE_ASSET_VERSION = assetVersion;
    PORTRAIT_ENTRIES = portraits;
    MANIFEST_PALETTES = palettes || {};
    if (previousVersion !== assetVersion) RECOLORED_BUST_CACHE.clear();
    for (const avatar of AVATAR_CANVASES) {
        avatar._onSpriteMetadataLoaded(previousVersion !== assetVersion);
    }
});

// Portrait source for one sprite, from the manifest: a generated 64 px bust
// (`portrait`) wins over the authored head-and-shoulders crop
// (`portraitCrop`, cell-local pixels of the composed south idle frame).
// Neither present means this character has no portrait and keeps the
// full-body avatar.
function portraitSourceFor(spriteId) {
    const entry = PORTRAIT_ENTRIES.get(spriteId);
    return {
        crop: entry?.crop || null,
        bust: entry?.bust || null,
        alert: entry?.alert || null,
        celebrate: entry?.celebrate || null,
        face: entry?.face || null,
        paletteSource: entry?.paletteSource || null,
    };
}

function selectBustPath(portrait, expression) {
    if (!portrait) return null;
    if (expression === 'alert' && portrait.alert) return portrait.alert;
    if (expression === 'celebrate' && portrait.celebrate) return portrait.celebrate;
    return portrait.bust || null;
}

// A few busts use a different swatch for the sheet's trim, or only retain
// isolated flecks of it. Match one exact shade of existing piping per bust
// inside [x, y, width, height, RGB]. Keep the highlights, shadows and face
// outside the swap, even where the artist reused that shade elsewhere.
const BUST_TRIM_PATCHES = {
    'agent.claude.fable':        [23, 41, 10, 12, 0xedb85a],
    'agent.claude.fable.b':      [20, 42, 16, 11, 0xebae60],
    'agent.claude.haiku':        [20, 44, 14,  6, 0x6e8550],
    'agent.claude.mythos':       [17, 44, 24,  8, 0xd68d70],
    'agent.claude.opus.b':       [23, 42, 29, 11, 0xd5946d],
    'agent.deepseek.flash.high': [20, 41, 19, 12, 0x89b29a],
    'agent.deepseek.pro':        [20, 44, 14,  3, 0x3f6f59],
    'agent.gemini.flash':        [14, 43, 27,  9, 0xa55640],
    'agent.gemini.hydrogen.b':   [21, 43, 13, 12, 0xa4d4e4],
    'agent.grok.base':           [13, 35, 27, 18, 0x77d9f0],
    'agent.kimi.base':           [22, 42, 13,  8, 0xdfaf68],
    'agent.zai.glm.b':           [22, 40, 23, 13, 0x246a52],
};

export function restoreBustTrimSource(data, spriteId, trimSource) {
    const patch = BUST_TRIM_PATCHES[spriteId];
    if (!patch || !trimSource) return;
    const [x, y, width, height, swatch] = patch;
    for (let row = y; row < y + height; row++) {
        for (let col = x; col < x + width; col++) {
            const i = (row * 64 + col) * 4;
            if (data[i + 3] !== 255) continue;
            const rgb = (data[i] << 16) | (data[i + 1] << 8) | data[i + 2];
            if (rgb === swatch) data.set(trimSource, i);
        }
    }
}

function recolorPortraitBustImage(bustImage, bustPath, {
    agent = null,
    identity = null,
    spriteId = null,
    manifestSource = null,
} = {}) {
    if (!bustImage || !spriteId) return bustImage;
    const compositor = Compositor.shared();
    const providerKey = providerPaletteKey(agent || {});
    const paletteKey = identity?.paletteKey || providerKey;
    const sheetSource = compositor?.assets?.getEntry?.(spriteId)?.paletteSource || manifestSource || null;
    if (!sheetSource) return bustImage;
    const trimRamp = compositor?.assets?.palettes?.[paletteKey]?.trim
        || MANIFEST_PALETTES?.[paletteKey]?.trim
        || null;
    const variant = agentPaletteVariant(agent?.id, agent?.model, providerKey);
    const index = variantIndex(variant);
    const teamTrim = agentTrimAccent(agent);
    const activeSource = robeShifts(index, sheetSource.robeTurns)
        ? sheetSource
        : { trim: sheetSource?.trim };
    const colors = paletteSwapColors(activeSource, trimRamp, index, teamTrim);
    if (!colors.robe.length && !colors.trim.length) return bustImage;

    const key = `${bustPath}|${SPRITE_ASSET_VERSION}|${spriteId}|${paletteKey}|${index}|${teamTrim || ''}`;
    const cached = RECOLORED_BUST_CACHE.get(key);
    if (cached) {
        RECOLORED_BUST_CACHE.delete(key);
        RECOLORED_BUST_CACHE.set(key, cached);
        return cached;
    }
    const w = bustImage.naturalWidth || bustImage.width;
    const h = bustImage.naturalHeight || bustImage.height;
    if (!w || !h || typeof document === 'undefined') return bustImage;
    const off = document.createElement('canvas');
    off.width = w;
    off.height = h;
    const octx = off.getContext('2d', { willReadFrequently: true });
    if (!octx) return bustImage;
    octx.imageSmoothingEnabled = false;
    octx.drawImage(bustImage, 0, 0);
    try {
        const img = octx.getImageData(0, 0, w, h);
        // Restore the source only on a cache miss. PaletteSwap still owns
        // provider ramp selection and the harness/team override.
        if (w === 64 && h === 64) restoreBustTrimSource(img.data, spriteId, colors.trim[0]);
        applyPaletteSwap(img.data, index, colors);
        octx.putImageData(img, 0, 0);
    } catch {
        return bustImage;
    }
    RECOLORED_BUST_CACHE.set(key, off);
    while (RECOLORED_BUST_CACHE.size > RECOLORED_BUST_CACHE_LIMIT) {
        RECOLORED_BUST_CACHE.delete(RECOLORED_BUST_CACHE.keys().next().value);
    }
    return off;
}

/**
 * Asynchronously resolve a deterministic PaletteSwap-recolored 64x64 NB3
 * `portrait.png` bust canvas from `(model, effort, provider, id)`. Used by
 * Chronicle Tapestry so both today and historical days display crisp RPG busts.
 */
export async function resolvePortraitBustCanvas({
    model = null,
    effort = null,
    provider = '',
    id = null,
    agentColor = null,
    teamName = null,
    expression = 'default',
} = {}) {
    if (typeof Image !== 'function' || typeof document === 'undefined') return null;
    const identity = getModelVisualIdentity(model, effort, provider, id || null);
    const spriteId = identity?.spriteId;
    if (!spriteId) return null;
    const meta = await loadSpriteMetadata();
    const entry = meta?.portraits?.get?.(spriteId) || PORTRAIT_ENTRIES.get(spriteId) || null;
    const preferredPath = selectBustPath(entry, expression) || `characters/${spriteId}/portrait.png`;
    let record = loadPortraitImage(preferredPath);
    if (!record.loaded && !record.failed) await record.promise;
    if (record.failed && preferredPath !== entry?.bust && entry?.bust) {
        record = loadPortraitImage(entry.bust);
        if (!record.loaded && !record.failed) await record.promise;
    }
    const img = record?.loaded || (record?.image?.complete && record.image.naturalWidth) ? record.image : null;
    if (!img) return null;
    return recolorPortraitBustImage(img, preferredPath, {
        agent: { id, model, effort, provider, agentColor, teamName },
        identity,
        spriteId,
        manifestSource: entry?.paletteSource || null,
    });
}

// 9.9 — where a fixed-scale window sits in the authored crop. `top` (the
// Activity Panel sheet) keeps the crop's top edge. `face` (the Dashboard
// niche) sits three quarters of the way down the crop's spare height, so a
// tall hat gives way to eyes and hair; a manifest `portraitFace` centres the
// window on the face instead (eyes just above the middle), inside the cell.
function cropWindow(crop, face, winW, winH, cellSize, anchor) {
    if (anchor === 'face' && face) {
        return {
            sx: Math.max(0, Math.min(cellSize - winW, face.x - Math.floor(winW / 2))),
            sy: Math.max(0, Math.min(cellSize - winH, face.y - Math.floor(winH * 0.45))),
        };
    }
    return {
        sx: crop.x + Math.floor((crop.w - winW) / 2),
        sy: anchor === 'face' ? crop.y + Math.floor((crop.h - winH) * 0.75) : crop.y,
    };
}

const SPRITE_IMAGE_CACHE = new Map();

function loadSpriteImage(spriteId) {
    const key = `${spriteId}|${SPRITE_ASSET_VERSION}`;
    const cached = SPRITE_IMAGE_CACHE.get(key);
    if (cached) return cached;

    const image = new Image();
    const record = {
        image,
        loaded: false,
        failed: false,
        promise: null,
    };
    record.promise = new Promise((resolve) => {
        image.onload = () => {
            record.loaded = true;
            resolve(record);
        };
        image.onerror = () => {
            record.failed = true;
            resolve(record);
        };
    });
    image.src = `assets/sprites/characters/${spriteId}/sheet.png?v=${SPRITE_ASSET_VERSION}`;
    SPRITE_IMAGE_CACHE.set(key, record);
    return record;
}

// Generated portrait busts (manifest `portrait` path, relative to the sprite
// root), cached per path and asset version like the sheets above.
function loadPortraitImage(relativePath) {
    const key = `portrait|${relativePath}|${SPRITE_ASSET_VERSION}`;
    const cached = SPRITE_IMAGE_CACHE.get(key);
    if (cached) return cached;

    const image = new Image();
    const record = { image, loaded: false, failed: false, promise: null };
    record.promise = new Promise((resolve) => {
        image.onload = () => {
            record.loaded = true;
            resolve(record);
        };
        image.onerror = () => {
            record.failed = true;
            resolve(record);
        };
    });
    image.src = `assets/sprites/${relativePath}?v=${SPRITE_ASSET_VERSION}`;
    SPRITE_IMAGE_CACHE.set(key, record);
    return record;
}

// Idle, south-facing frame row: matches SpriteSheet.js layout.
const IDLE_SOUTH_ROW = 6;

export function fitAvatarFrame(width, height, maxWidth, maxHeight, integer = false) {
    const fit = Math.min(maxWidth / Math.max(1, width), maxHeight / Math.max(1, height));
    const scale = integer && fit >= 1 ? Math.min(4, Math.floor(fit)) : fit;
    return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) };
}

// Canvas box and the frame area the sprite is fitted into, per size.
const AVATAR_SIZES = Object.freeze({
    hero: { w: 64, h: 64, bodyW: 60, bodyH: 58, portraitW: 64, portraitH: 64 },
    // 7.8 + 9.9 — Dashboard row niche and child-strip chip. `crisp` sizes blit
    // the portrait at an exact integer scale (1x clipped when the crop is
    // larger than the box), with no vector ground ellipse and no effort crest:
    // a static face on the art-pixel grid, nothing that implies motion. The
    // niche shows a 22x20 face window at exactly 2x.
    niche: { w: 44, h: 40, bodyW: 44, bodyH: 40, portraitW: 44, portraitH: 40, crisp: true, cropScale: 2, window: 'face' },
    // 9.9 — the roomy row tier on an uncrowded ultrawide Dashboard: a 32x32
    // face window at 2x.
    nicheRoomy: { w: 64, h: 64, bodyW: 64, bodyH: 64, portraitW: 64, portraitH: 64, crisp: true, cropScale: 2, window: 'face' },
    chip: { w: 26, h: 26, bodyW: 26, bodyH: 26, portraitW: 26, portraitH: 26, crisp: true },
    // 7.4 — Activity Panel character-sheet portrait: a 32x32 top-anchored
    // window of the authored crop drawn at exactly 2x (64x64), crisp.
    sheet: { w: 64, h: 64, bodyW: 64, bodyH: 64, portraitW: 64, portraitH: 64, crisp: true, cropScale: 2 },
});

export class AvatarCanvas {
    // size: 'niche' (44x40 Dashboard row) | 'nicheRoomy' (64x64 roomy
    // Dashboard row) | 'chip' (26x26 child strip) | 'hero' (96x96 Dashboard
    // call card / selected detail) | 'sheet' (64x64 Activity Panel).
    constructor(agent, size = 'niche') {
        this.agent = agent;
        this.size = AVATAR_SIZES[size] ? size : 'niche';
        this.canvas = document.createElement('canvas');
        const dim = AVATAR_SIZES[this.size];
        this.canvas.width = dim.w;
        this.canvas.height = dim.h;
        this.canvas.style.width = `${dim.w}px`;
        this.canvas.style.height = `${dim.h}px`;
        this.canvas.style.imageRendering = 'pixelated';
        this.spriteImage = null;
        this.spriteId = null;
        this.spriteAssetVersion = null;
        this.spriteFailed = false;
        // 2.6 — last painted identity signature; repeated draw() calls from the
        // 1 Hz panel refresh repaint nothing while the signature holds.
        this._paintedKey = null;
        AVATAR_CANVASES.add(this);
        // 1.7 — redraw once the world's shared Compositor registers (avatars
        // can be created before the world renderer boots); the composited
        // path replaces the raw-sheet fallback on the next draw.
        this._unsubscribeSharedCompositor = Compositor.onSharedAvailable(() => {
            if (AVATAR_CANVASES.has(this)) this.redraw();
        });
        this.draw();
    }

    // Force the next draw to repaint even if the identity signature is
    // unchanged (asset arrival, asset version change).
    redraw() {
        this._paintedKey = null;
        this.draw();
    }

    // 9.9 — switch between the compact and roomy Dashboard niche in place.
    resize(size) {
        if (!AVATAR_SIZES[size] || size === this.size) return;
        this.size = size;
        const dim = AVATAR_SIZES[size];
        this.canvas.width = dim.w;
        this.canvas.height = dim.h;
        this.canvas.style.width = `${dim.w}px`;
        this.canvas.style.height = `${dim.h}px`;
        this.redraw();
    }

    draw() {
        // B.2 — CPU-backed: the composed sheet it crops is a CPU canvas, and a
        // GPU-backed avatar made Chrome keep a GPU copy of each whole sheet.
        const ctx = this.canvas.getContext('2d', { willReadFrequently: true });
        const w = this.canvas.width;
        const h = this.canvas.height;
        const app = this.agent.appearance;
        const identity = getModelVisualIdentity(this.agent.model, this.agent.effort, this.agent.provider, this.agent.id);
        const trim = identity.trim?.[0] || app.shirt;
        const accent = identity.accent?.[0] || app.skin;

        const key = this._renderKey(identity, app);
        if (this._paintedKey !== null && this._paintedKey === key) return;
        this._paintedKey = key;

        ctx.clearRect(0, 0, w, h);
        ctx.imageSmoothingEnabled = false;

        if (this._drawGeneratedSprite(ctx, identity, accent)) {
            return;
        }

        ctx.save();
        ctx.translate(w / 2, h / 2 + 4);

        // Scale up for visibility
        const scale = 1.3;
        ctx.scale(scale, scale);

        // Legs
        ctx.strokeStyle = app.pants;
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.moveTo(-3, 8);
        ctx.lineTo(-4, 16);
        ctx.stroke();
        ctx.beginPath();
        ctx.moveTo(3, 8);
        ctx.lineTo(4, 16);
        ctx.stroke();

        // Body
        ctx.fillStyle = identity.family === 'codex' || identity.family === 'claude' || identity.family === 'kimi' || identity.family === 'deepseek' || identity.family === 'zai' ? trim : app.shirt;
        ctx.fillRect(-5, -2, 10, 12);
        this._drawModelInsignia(ctx, identity, accent, trim);

        // Arms
        ctx.strokeStyle = app.skin;
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.moveTo(-5, 0);
        ctx.lineTo(-8, 7);
        ctx.stroke();
        ctx.beginPath();
        ctx.moveTo(5, 0);
        ctx.lineTo(8, 7);
        ctx.stroke();

        // Head
        ctx.fillStyle = app.skin;
        ctx.beginPath();
        ctx.arc(0, -6, 5, 0, Math.PI * 2);
        ctx.fill();

        // Hair
        ctx.fillStyle = app.hair;
        switch (app.hairStyle) {
            case 'short':
                ctx.beginPath();
                ctx.arc(0, -8, 5, Math.PI, 0);
                ctx.fill();
                break;
            case 'long':
                ctx.beginPath();
                ctx.arc(0, -8, 5, Math.PI, 0);
                ctx.fill();
                ctx.fillRect(-5, -8, 2, 8);
                ctx.fillRect(3, -8, 2, 8);
                break;
            case 'spiky':
                ctx.beginPath();
                ctx.moveTo(-4, -8);
                ctx.lineTo(-2, -14);
                ctx.lineTo(0, -9);
                ctx.lineTo(2, -14);
                ctx.lineTo(4, -8);
                ctx.fill();
                break;
            case 'mohawk':
                ctx.fillRect(-1, -14, 2, 6);
                break;
        }

        // Eyes
        ctx.fillStyle = '#000';
        switch (app.eyeStyle) {
            case 'normal':
                ctx.fillRect(-3, -7, 2, 2);
                ctx.fillRect(1, -7, 2, 2);
                break;
            case 'happy':
                ctx.lineWidth = 0.8;
                ctx.strokeStyle = '#000';
                ctx.beginPath();
                ctx.arc(-2, -6, 1.5, 0, Math.PI);
                ctx.stroke();
                ctx.beginPath();
                ctx.arc(2, -6, 1.5, 0, Math.PI);
                ctx.stroke();
                break;
            case 'determined':
                ctx.fillRect(-3, -7, 2, 1.5);
                ctx.fillRect(1, -7, 2, 1.5);
                break;
            case 'sleepy':
                ctx.strokeStyle = '#000';
                ctx.lineWidth = 1;
                ctx.beginPath();
                ctx.moveTo(-3, -6);
                ctx.lineTo(-1, -6);
                ctx.stroke();
                ctx.beginPath();
                ctx.moveTo(1, -6);
                ctx.lineTo(3, -6);
                ctx.stroke();
                break;
        }

        this._drawModelHeadgear(ctx, identity, accent, trim, app);

        ctx.restore();
    }

    _drawGeneratedSprite(ctx, identity, accent) {
        const spriteId = identity.spriteId;
        if (!spriteId || this.spriteFailed) return false;
        if (this._drawPortrait(ctx, identity, accent, spriteId)) return true;
        const source = this._avatarSheetSource(identity, spriteId);
        if (!source) return false;

        const sourceWidth = source.image.naturalWidth || source.image.width;
        const cellSize = source.cellSize || Math.floor(sourceWidth / 8);
        if (!Number.isFinite(cellSize) || cellSize <= 0) return false;
        const bounds = this._spriteFrameBounds(source, cellSize, source.row ?? IDLE_SOUTH_ROW);
        const sourceW = bounds.maxX - bounds.minX + 1;
        const sourceH = bounds.maxY - bounds.minY + 1;
        if (AVATAR_SIZES[this.size].crisp) {
            // 7.8 — no crop metadata: show the body's top (head and shoulders)
            // at an exact integer scale instead of a fractional full-body fit.
            const box = AVATAR_SIZES[this.size];
            const fit = Math.min(box.bodyW / sourceW, box.bodyH / sourceH);
            const scale = Math.max(1, Math.min(4, Math.floor(fit)));
            const drawW = sourceW * scale;
            const drawH = sourceH * scale;
            const dx = Math.round((this.canvas.width - drawW) / 2);
            const dy = drawH > this.canvas.height ? 1 : Math.round((this.canvas.height - drawH) / 2);
            ctx.drawImage(source.image, bounds.minX, (source.row ?? IDLE_SOUTH_ROW) * cellSize + bounds.minY,
                sourceW, sourceH, dx, dy, drawW, drawH);
            return true;
        }
        const hero = this.size === 'hero';
        const box = AVATAR_SIZES[this.size];
        const { width: targetW, height: targetH } = fitAvatarFrame(
            sourceW, sourceH, box.bodyW, box.bodyH, hero,
        );
        const dx = Math.round((this.canvas.width - targetW) / 2);
        const groundPad = hero ? 8 : 3;
        const dy = Math.round(this.canvas.height - targetH - groundPad);

        ctx.save();
        // Warm-tinted ground shadow so the avatar sits in the parchment niche
        // behind it (village house style, #20) rather than on a cold black dab.
        const ellipseRx = hero ? 24 : Math.round(box.bodyW * 0.35);
        const ellipseRy = hero ? 6 : 4;
        const ellipseY = this.canvas.height - (hero ? 7 : 5);
        ctx.fillStyle = 'rgba(20, 12, 6, 0.34)';
        ctx.beginPath();
        ctx.ellipse(this.canvas.width / 2, ellipseY, ellipseRx, ellipseRy, 0, 0, Math.PI * 2);
        ctx.fill();
        ctx.drawImage(
            source.image,
            bounds.minX,
            (source.row ?? IDLE_SOUTH_ROW) * cellSize + bounds.minY,
            sourceW,
            sourceH,
            dx,
            dy,
            targetW,
            targetH
        );
        this._drawEffortCrest(ctx, identity, accent);
        ctx.restore();
        return true;
    }

    // 2.6 — head-and-shoulders portrait: a generated 64 px bust when the
    // manifest carries one, else the authored crop of the composed south idle
    // frame at integer enlargement. The crop is taken from the accessory-free
    // composite so a runtime effort crown can never be sliced in half — the
    // crown stays on the full body in the World and the corner crest states the
    // tier. Returns false whenever no portrait metadata resolves, which
    // leaves the full-body avatar exactly as it was.
    _drawPortrait(ctx, identity, accent, spriteId) {
        const box = AVATAR_SIZES[this.size];
        if (!box.portraitW || !box.portraitH) return false;
        const portrait = portraitSourceFor(spriteId);
        const { crop, bust, face, paletteSource } = portrait;
        const expression = portraitExpressionForAgent(this.agent);
        const preferredPath = selectBustPath(portrait, expression);

        let activeBustPath = preferredPath;
        let bustImage = preferredPath ? this._bustImage(preferredPath) : null;
        if (!bustImage && preferredPath && bust && preferredPath !== bust) {
            activeBustPath = bust;
            bustImage = this._bustImage(bust);
        }
        if (bustImage) {
            const bw = bustImage.naturalWidth || bustImage.width;
            const bh = bustImage.naturalHeight || bustImage.height;
            const paintedBust = this._recoloredBust(bustImage, activeBustPath, identity, spriteId, paletteSource);
            if (bw <= box.portraitW && bh <= box.portraitH) {
                this._drawPortraitImage(ctx, paintedBust, 0, 0, bw, bh, box, {
                    bottomAlign: true,
                });
                this._drawEffortCrest(ctx, identity, accent);
                return true;
            }
            if (box.crisp) {
                // Compact `niche` (44x40) and `chip` (26x26): crisp 1:1
                // integer-aligned face window of the 64x64 NB3 bust.
                const { sx, sy, sw, sh } = resolveBustFaceWindow(bw, bh, box.portraitW, box.portraitH);
                const dx = Math.round((this.canvas.width - sw) / 2);
                const dy = Math.round((this.canvas.height - sh) / 2);
                ctx.drawImage(paintedBust, sx, sy, sw, sh, dx, dy, sw, sh);
                return true;
            }
        }
        if (!crop) return false;

        const source = this._avatarSheetSource(identity, spriteId, { accessory: false });
        if (!source) return false;
        const cellSize = source.cellSize || Math.floor((source.image.naturalWidth || source.image.width) / 8);
        if (!Number.isFinite(cellSize) || cellSize <= 0) return false;
        // Crop metadata authored against a different cell size cannot be
        // trusted; fall back to the full body rather than blit garbage.
        if (crop.x + crop.w > cellSize || crop.y + crop.h > cellSize) return false;

        if (box.cropScale) {
            // 7.4 / 9.9 — fixed integer enlargement: clip the crop to the
            // window the box holds at that scale, bottom-aligned in the box.
            const winW = Math.min(crop.w, Math.floor(box.w / box.cropScale));
            const winH = Math.min(crop.h, Math.floor(box.h / box.cropScale));
            const { sx, sy } = cropWindow(crop, face, winW, winH, cellSize, box.window);
            const drawW = winW * box.cropScale;
            const drawH = winH * box.cropScale;
            ctx.drawImage(source.image, sx, (source.row ?? IDLE_SOUTH_ROW) * cellSize + sy, winW, winH,
                Math.round((this.canvas.width - drawW) / 2), this.canvas.height - drawH, drawW, drawH);
            return true;
        }
        this._drawPortraitImage(
            ctx,
            source.image,
            crop.x,
            (source.row ?? IDLE_SOUTH_ROW) * cellSize + crop.y,
            crop.w,
            crop.h,
            box,
        );
        this._drawEffortCrest(ctx, identity, accent);
        return true;
    }

    _drawPortraitImage(ctx, image, sx, sy, sw, sh, box, { bottomAlign = false } = {}) {
        let { width: targetW, height: targetH } = fitAvatarFrame(sw, sh, box.portraitW, box.portraitH, true);
        if (box.crisp && (targetW < sw || targetH < sh)) {
            // 7.8 — never downscale a crisp portrait: 1x, centred, clipped.
            targetW = sw;
            targetH = sh;
        }
        const dx = Math.round((this.canvas.width - targetW) / 2);
        const dy = bottomAlign
            ? Math.max(0, this.canvas.height - targetH)
            : Math.round((this.canvas.height - targetH) / 2);
        ctx.save();
        ctx.drawImage(image, sx, sy, sw, sh, dx, dy, targetW, targetH);
        ctx.restore();
    }

    // Generated bust (manifest `portrait` path). Loaded once per path and
    // asset version through the shared image cache; the avatar repaints when
    // it arrives.
    _bustImage(path) {
        const record = loadPortraitImage(path);
        if (record.failed) return null;
        if (record.loaded || (record.image.complete && record.image.naturalWidth)) return record.image;
        record.promise.then(() => {
            if (AVATAR_CANVASES.has(this)) this.redraw();
        });
        return null;
    }

    // Apply the exact PaletteSwap robe variant + team/harness trim shift that
    // Compositor applies to the world sheet.
    _recoloredBust(bustImage, bustPath, identity, spriteId, manifestSource) {
        return recolorPortraitBustImage(bustImage, bustPath, {
            agent: this.agent,
            identity,
            spriteId,
            manifestSource,
        });
    }

    // 1.7 — the avatar requests the exact composited bitmap the world draws
    // (palette variant + effort accessory + team trim) from the shared
    // Compositor, keyed identically, so World and Dashboard show the same
    // villager and share one cache. Falls back to the raw sheet image while
    // the compositor is unavailable (early boot) or missing the asset.
    _avatarSheetSource(identity, spriteId, { accessory: withAccessory = true } = {}) {
        const compositor = Compositor.shared();
        if (compositor) {
            const providerKey = providerPaletteKey(this.agent);
            const paletteKey = identity.paletteKey || providerKey;
            const entry = compositor.assets?.getEntry?.(spriteId) || null;
            const accessory = withAccessory
                ? resolveHeadAccessory({
                    effortAccessory: identity.effortAccessory || null,
                    allowEffort: identity.allowRuntimeEffortAccessory !== false,
                    agentId: this.agent?.id ?? null,
                    headCovered: entry?.headCovered === true,
                    headBare: entry?.headBare === true,
                })
                : null;
            const cell = avatarIdleCell(compositor, spriteId, paletteKey, this._paletteVariant(providerKey),
                accessory, this._teamTrimAccent());
            if (cell) return { image: cell, cellSize: cell.width, row: 0 };
        }
        if (!this._ensureSpriteImage(spriteId)) return null;
        if (!this.spriteImage.complete || !this.spriteImage.naturalWidth) return null;
        return { image: this.spriteImage };
    }

    // Same variant as AgentSprite._hashVariant so the avatar lands on the same
    // Compositor cache entry the world uses.
    _paletteVariant(providerKey) {
        return agentPaletteVariant(this.agent?.id, this.agent?.model, providerKey);
    }

    // Mirrors AgentSprite._teamTrimAccent (harness or team sash, null solo).
    _teamTrimAccent() {
        return agentTrimAccent(this.agent);
    }

    _ensureSpriteImage(spriteId) {
        if (this.spriteImage && this.spriteId === spriteId && this.spriteAssetVersion === SPRITE_ASSET_VERSION) return true;
        this.spriteId = spriteId;
        this.spriteAssetVersion = SPRITE_ASSET_VERSION;
        this.spriteFailed = false;
        const record = loadSpriteImage(spriteId);
        this.spriteImage = record.image;
        if (record.failed) {
            this.spriteFailed = true;
            return false;
        }
        if (record.loaded || (record.image.complete && record.image.naturalWidth)) return true;
        record.promise.then(() => {
            if (AVATAR_CANVASES.has(this)) this.redraw();
        });
        return false;
    }

    // 2.6 — the manifest read supplies both the asset version and the portrait
    // metadata, so a resolved manifest always repaints: the portrait may have
    // just become available for this identity.
    _onSpriteMetadataLoaded(versionChanged) {
        if (versionChanged) {
            this.spriteImage = null;
            this.spriteFailed = false;
        }
        this.redraw();
    }

    // Everything the painted pixels depend on. Identical key means the canvas
    // already holds this exact avatar, so the 1 Hz panel refresh and the
    // dashboard's per-frame draw calls cost nothing.
    _renderKey(identity, appearance) {
        const app = appearance || {};
        const spriteId = identity.spriteId || '';
        const portrait = spriteId ? portraitSourceFor(spriteId) : { crop: null, bust: null, alert: null, celebrate: null, face: null };
        const crop = portrait.crop;
        const expression = portraitExpressionForAgent(this.agent);
        const activeBust = selectBustPath(portrait, expression) || '';
        return [
            this.size,
            SPRITE_ASSET_VERSION,
            spriteId,
            identity.paletteKey || '',
            identity.effortTier || '',
            identity.effortAccessory || '',
            identity.modelClass || '',
            this._paletteVariant(providerPaletteKey(this.agent)),
            this._teamTrimAccent() || '',
            Compositor.shared() ? 'composited' : 'sheet',
            this.spriteFailed ? 'failed' : '',
            expression,
            activeBust,
            crop ? `${crop.x},${crop.y},${crop.w},${crop.h}` : '',
            portrait.face ? `${portrait.face.x},${portrait.face.y}` : '',
            app.skin || '',
            app.shirt || '',
            app.pants || '',
            app.hair || '',
            app.hairStyle || '',
            app.eyeStyle || '',
            app.accessory || '',
        ].join('|');
    }

    // Content bounds of one sheet cell, cached on the source itself (the
    // Compositor's canvases and the raw Images are both long-lived, shared
    // objects — the Compositor uses the same __cv* stash convention).
    _spriteFrameBounds(source, cellSize, sourceRow) {
        const image = source.image;
        const cacheKey = `${cellSize}|${sourceRow}`;
        if (image.__cvAvatarBounds?.key === cacheKey) return image.__cvAvatarBounds.bounds;

        const scratch = document.createElement('canvas');
        scratch.width = cellSize;
        scratch.height = cellSize;
        const ctx = scratch.getContext('2d', { willReadFrequently: true });
        ctx.imageSmoothingEnabled = false;
        ctx.drawImage(image, 0, sourceRow * cellSize, cellSize, cellSize, 0, 0, cellSize, cellSize);
        const data = ctx.getImageData(0, 0, cellSize, cellSize).data;
        scratch.width = 0;
        scratch.height = 0;
        let minX = cellSize;
        let minY = cellSize;
        let maxX = 0;
        let maxY = 0;
        for (let y = 0; y < cellSize; y++) {
            for (let x = 0; x < cellSize; x++) {
                const alpha = data[((cellSize * y + x) << 2) + 3];
                if (alpha <= 16) continue;
                minX = Math.min(minX, x);
                minY = Math.min(minY, y);
                maxX = Math.max(maxX, x);
                maxY = Math.max(maxY, y);
            }
        }
        const bounds = (minX > maxX || minY > maxY)
            ? { minX: 0, minY: 0, maxX: cellSize - 1, maxY: cellSize - 1 }
            : {
                minX: Math.max(0, minX - 2),
                minY: Math.max(0, minY - 2),
                maxX: Math.min(cellSize - 1, maxX + 2),
                maxY: Math.min(cellSize - 1, maxY + 1),
            };
        image.__cvAvatarBounds = { key: cacheKey, bounds };
        return bounds;
    }

    _drawEffortCrest(ctx, identity, accent) {
        if (identity.showDashboardEffortCrest === false) return;
        if (AVATAR_SIZES[this.size]?.crisp) return;
        if (!identity.effortTier || identity.effortTier === 'none') return;
        const cx = this.canvas.width - 9;
        const cy = 10;
        ctx.strokeStyle = '#120d09';
        ctx.fillStyle = accent;
        ctx.lineWidth = 2;
        if (identity.effortTier === 'xhigh' || identity.effortTier === 'max' || identity.effortTier === 'ultra') {
            ctx.beginPath();
            ctx.arc(cx, cy, 6, 0, Math.PI * 2);
            ctx.stroke();
            ctx.lineWidth = 1;
            ctx.strokeStyle = accent;
            ctx.stroke();
            if (identity.effortTier !== 'xhigh') {
                ctx.fillRect(cx - 1, cy - 1, 2, 2);
            }
            if (identity.effortTier === 'ultra') {
                ctx.beginPath();
                ctx.moveTo(cx, cy - 9);
                ctx.lineTo(cx, cy - 7);
                ctx.moveTo(cx - 9, cy);
                ctx.lineTo(cx - 7, cy);
                ctx.moveTo(cx + 7, cy);
                ctx.lineTo(cx + 9, cy);
                ctx.stroke();
            }
            return;
        }
        if (identity.effortTier === 'high') {
            ctx.beginPath();
            ctx.moveTo(cx - 5, cy + 4);
            ctx.lineTo(cx, cy - 6);
            ctx.lineTo(cx + 5, cy + 4);
            ctx.closePath();
            ctx.stroke();
            ctx.fill();
            return;
        }
        if (identity.effortTier === 'medium') {
            ctx.fillRect(cx - 5, cy - 1, 10, 3);
            return;
        }
        if (identity.effortTier === 'low') {
            ctx.fillRect(cx - 2, cy - 1, 4, 3);
            return;
        }
        if (identity.effortTier === 'minimal') {
            ctx.fillRect(cx - 1, cy - 1, 2, 2);
        }
    }

    _drawModelInsignia(ctx, identity, accent, trim) {
        if (identity.modelClass === 'fable' || identity.modelClass === 'mythos') {
            // four-point radiant star — mythic tier above the opus diamond
            ctx.strokeStyle = accent;
            ctx.lineWidth = 1;
            ctx.beginPath();
            ctx.moveTo(0, -3);
            ctx.lineTo(2, 2);
            ctx.lineTo(6, 3);
            ctx.lineTo(2, 4);
            ctx.lineTo(0, 9);
            ctx.lineTo(-2, 4);
            ctx.lineTo(-6, 3);
            ctx.lineTo(-2, 2);
            ctx.closePath();
            ctx.stroke();
            ctx.fillStyle = '#ffd6f0';
            ctx.fillRect(-1, 2, 2, 2);
            return;
        }

        if (identity.modelClass === 'opus') {
            ctx.strokeStyle = accent;
            ctx.lineWidth = 1;
            ctx.beginPath();
            ctx.moveTo(0, -2);
            ctx.lineTo(4, 3);
            ctx.lineTo(0, 9);
            ctx.lineTo(-4, 3);
            ctx.closePath();
            ctx.stroke();
            ctx.fillStyle = '#ffe7a8';
            ctx.fillRect(-1, 3, 2, 3);
            return;
        }

        if (identity.modelClass === 'sonnet') {
            ctx.fillStyle = accent;
            ctx.fillRect(-3, 0, 6, 2);
            ctx.strokeStyle = '#fff4cf';
            ctx.lineWidth = 1;
            ctx.beginPath();
            ctx.moveTo(-4, 7);
            ctx.lineTo(4, 1);
            ctx.stroke();
            return;
        }

        if (identity.modelClass === 'glm') {
            // filled hex sigil — GLM flagship
            ctx.fillStyle = accent;
            ctx.beginPath();
            ctx.moveTo(0, 0);
            ctx.lineTo(2.6, 1.5);
            ctx.lineTo(2.6, 4.5);
            ctx.lineTo(0, 6);
            ctx.lineTo(-2.6, 4.5);
            ctx.lineTo(-2.6, 1.5);
            ctx.closePath();
            ctx.fill();
            ctx.strokeStyle = trim;
            ctx.lineWidth = 1;
            ctx.stroke();
            return;
        }

        if (identity.modelClass === 'glm-flash') {
            // lightning bolt — flash tier
            ctx.fillStyle = accent;
            ctx.beginPath();
            ctx.moveTo(1, 0);
            ctx.lineTo(-2, 3);
            ctx.lineTo(0, 3);
            ctx.lineTo(-1, 6);
            ctx.lineTo(2, 3);
            ctx.lineTo(0, 3);
            ctx.closePath();
            ctx.fill();
            return;
        }

        if (identity.modelClass === 'haiku') {
            ctx.fillStyle = accent;
            ctx.beginPath();
            ctx.moveTo(-3, 4);
            ctx.lineTo(3, 4);
            ctx.lineTo(0, 8);
            ctx.closePath();
            ctx.fill();
            return;
        }

        if (identity.modelClass === 'spark') {
            ctx.fillStyle = accent;
            ctx.beginPath();
            ctx.moveTo(1, -1);
            ctx.lineTo(5, -1);
            ctx.lineTo(2, 3);
            ctx.lineTo(5, 3);
            ctx.lineTo(-1, 9);
            ctx.lineTo(1, 5);
            ctx.lineTo(-3, 5);
            ctx.closePath();
            ctx.fill();
            return;
        }

        if (identity.modelClass === 'gpt55') {
            ctx.strokeStyle = accent;
            ctx.lineWidth = 1;
            ctx.beginPath();
            ctx.moveTo(0, 0);
            ctx.lineTo(4, 4);
            ctx.lineTo(0, 8);
            ctx.lineTo(-4, 4);
            ctx.closePath();
            ctx.stroke();
            ctx.fillStyle = trim;
            ctx.fillRect(-1, 3, 2, 2);
            return;
        }

        if (identity.modelClass === 'gpt54') {
            ctx.strokeStyle = accent;
            ctx.lineWidth = 1;
            ctx.beginPath();
            ctx.arc(0, 4, 4, 0, Math.PI * 2);
            ctx.stroke();
            ctx.fillStyle = trim;
            ctx.fillRect(-1, 1, 2, 6);
            return;
        }

        if (identity.modelClass === 'gpt6astra') {
            ctx.fillStyle = accent;
            ctx.beginPath();
            ctx.moveTo(0, -2);
            ctx.lineTo(2, 2);
            ctx.lineTo(6, 4);
            ctx.lineTo(2, 6);
            ctx.lineTo(0, 10);
            ctx.lineTo(-2, 6);
            ctx.lineTo(-6, 4);
            ctx.lineTo(-2, 2);
            ctx.closePath();
            ctx.fill();
            return;
        }

        if (identity.modelClass === 'gpt56sol') {
            // radiant sun disc — 5.6 flagship
            ctx.fillStyle = trim;
            ctx.beginPath();
            ctx.arc(0, 4, 2.5, 0, Math.PI * 2);
            ctx.fill();
            ctx.strokeStyle = accent;
            ctx.lineWidth = 1;
            ctx.beginPath();
            for (let i = 0; i < 8; i++) {
                const a = (Math.PI / 4) * i;
                ctx.moveTo(Math.cos(a) * 4, 4 + Math.sin(a) * 4);
                ctx.lineTo(Math.cos(a) * 6, 4 + Math.sin(a) * 6);
            }
            ctx.stroke();
            return;
        }

        if (identity.modelClass === 'gpt56terra') {
            // twin mountain peaks — earth sentinel
            ctx.strokeStyle = accent;
            ctx.lineWidth = 1;
            ctx.beginPath();
            ctx.moveTo(-5, 8);
            ctx.lineTo(-2, 2);
            ctx.lineTo(0, 5);
            ctx.lineTo(2, 0);
            ctx.lineTo(5, 8);
            ctx.stroke();
            ctx.fillStyle = trim;
            ctx.fillRect(-1, 7, 2, 2);
            return;
        }

        if (identity.modelClass === 'gpt56luna') {
            // crescent moon — moonlit skirmisher
            ctx.fillStyle = accent;
            ctx.beginPath();
            ctx.arc(0, 4, 4, Math.PI * 0.25, Math.PI * 1.75);
            ctx.arc(1.6, 4, 3, Math.PI * 1.75, Math.PI * 0.25, true);
            ctx.closePath();
            ctx.fill();
            return;
        }

        if (identity.modelClass === 'carbon') {
            // faceted diamond prism — Carbon grand alchemist
            ctx.fillStyle = accent;
            ctx.beginPath();
            ctx.moveTo(0, -1);
            ctx.lineTo(5, 4);
            ctx.lineTo(0, 9);
            ctx.lineTo(-5, 4);
            ctx.closePath();
            ctx.fill();
            ctx.strokeStyle = trim;
            ctx.lineWidth = 0.8;
            ctx.stroke();
            return;
        }

        if (identity.modelClass === 'argon') {
            // twin noble-gas phials — Argon savant
            ctx.fillStyle = accent;
            ctx.fillRect(-4, 1, 3, 7);
            ctx.fillRect(1, 1, 3, 7);
            ctx.fillStyle = trim;
            ctx.fillRect(-4, 0, 3, 1.5);
            ctx.fillRect(1, 0, 3, 1.5);
            return;
        }

        if (identity.modelClass === 'neon') {
            // prism-arc emblem — central faceted prism flanked by twin curved discharge arcs
            ctx.fillStyle = trim;
            ctx.beginPath();
            ctx.moveTo(0, 0);
            ctx.lineTo(2.5, 4);
            ctx.lineTo(0, 8);
            ctx.lineTo(-2.5, 4);
            ctx.closePath();
            ctx.fill();
            ctx.strokeStyle = accent;
            ctx.lineWidth = 1.1;
            ctx.beginPath();
            ctx.arc(-1.8, 4, 4.4, Math.PI * 0.68, Math.PI * 1.32);
            ctx.stroke();
            ctx.beginPath();
            ctx.arc(1.8, 4, 4.4, -Math.PI * 0.32, Math.PI * 0.32);
            ctx.stroke();
            return;
        }

        if (identity.modelClass === 'helium') {
            // solar-aether orb with incandescent glint and tilted orbital ring — Gemini Helium aeronaut
            ctx.fillStyle = accent;
            ctx.beginPath();
            ctx.arc(0, 4.5, 2.8, 0, Math.PI * 2);
            ctx.fill();
            ctx.fillStyle = '#fff9d6';
            ctx.beginPath();
            ctx.arc(-0.85, 3.65, 0.95, 0, Math.PI * 2);
            ctx.fill();
            ctx.strokeStyle = trim;
            ctx.lineWidth = 0.9;
            ctx.beginPath();
            ctx.ellipse(0, 4.5, 5.2, 2.1, -0.35, 0, Math.PI * 2);
            ctx.stroke();
            return;
        }

        if (identity.modelClass === 'hydrogen' || identity.modelClass === 'gemini-flash') {
            // round spark alembic flask — Hydrogen / Gemini Flash
            ctx.fillStyle = accent;
            ctx.beginPath();
            ctx.arc(0, 5, 3.2, 0, Math.PI * 2);
            ctx.fill();
            ctx.fillStyle = trim;
            ctx.fillRect(-1.5, 0, 3, 2.2);
        }
    }

    _drawModelHeadgear(ctx, identity, accent, trim, app) {
        if (identity.effortTier === 'xhigh' || identity.effortTier === 'max' || identity.effortTier === 'ultra') {
            ctx.strokeStyle = accent;
            ctx.lineWidth = 1.2;
            ctx.beginPath();
            ctx.arc(0, -14, 6, 0, Math.PI * 2);
            ctx.stroke();
            if (identity.effortTier === 'ultra') {
                ctx.lineWidth = 1;
                ctx.beginPath();
                ctx.moveTo(0, -23);
                ctx.lineTo(0, -20);
                ctx.moveTo(-9, -14);
                ctx.lineTo(-6.5, -14);
                ctx.moveTo(6.5, -14);
                ctx.lineTo(9, -14);
                ctx.stroke();
            }
        } else if (identity.effortTier === 'high') {
            ctx.fillStyle = accent;
            ctx.beginPath();
            ctx.moveTo(-5, -12);
            ctx.lineTo(0, -17);
            ctx.lineTo(5, -12);
            ctx.closePath();
            ctx.fill();
        } else if (identity.effortTier === 'medium') {
            ctx.fillStyle = trim;
            ctx.fillRect(-5, -13, 10, 2);
        } else if (identity.effortTier === 'low') {
            ctx.fillStyle = trim;
            ctx.fillRect(-2, -13, 4, 2);
        } else if (identity.effortTier === 'minimal') {
            ctx.fillStyle = trim;
            ctx.fillRect(-1, -13, 2, 2);
        }

        if (identity.modelClass === 'haiku') {
            // small hooded cap, no brim — apprentice tier
            ctx.fillStyle = trim;
            ctx.beginPath();
            ctx.moveTo(-4, -10);
            ctx.lineTo(0, -13);
            ctx.lineTo(4, -10);
            ctx.lineTo(2, -7);
            ctx.lineTo(-2, -7);
            ctx.closePath();
            ctx.fill();
            return;
        }

        if (identity.family === 'claude') {
            ctx.fillStyle = trim;
            ctx.beginPath();
            ctx.moveTo(-6, -10);
            ctx.lineTo(0, -16);
            ctx.lineTo(6, -10);
            ctx.lineTo(3, -8);
            ctx.lineTo(-3, -8);
            ctx.closePath();
            ctx.fill();
            return;
        }

        if (identity.family === 'codex') {
            ctx.strokeStyle = '#182b31';
            ctx.lineWidth = 0.8;
            ctx.beginPath();
            ctx.rect(-4, -8, 3, 3);
            ctx.rect(1, -8, 3, 3);
            ctx.moveTo(-1, -6.5);
            ctx.lineTo(1, -6.5);
            ctx.stroke();
            return;
        }

        switch (app.accessory) {
            case 'crown':
                ctx.fillStyle = '#ffd700';
                ctx.fillRect(-4, -14, 8, 2);
                break;
            case 'hat':
                ctx.fillStyle = '#8b4513';
                ctx.fillRect(-6, -12, 12, 2);
                ctx.fillRect(-3, -16, 6, 4);
                break;
        }
    }

    /**
     * Effort-aura color for the hero portrait frame (#46): the agent's model
     * accent, escalating with reasoning effort tier. Falls back to gold.
     */
    auraColor() {
        const identity = getModelVisualIdentity(this.agent.model, this.agent.effort, this.agent.provider);
        const accent = identity.accent || [];
        const byTier = { minimal: 0, low: 0, medium: 0, high: 1, xhigh: 2, max: 2, ultra: 2 };
        const idx = byTier[identity.effortTier] ?? 0;
        return accent[idx] || accent[0] || '#d6a951';
    }

    destroy() {
        this._unsubscribeSharedCompositor?.();
        this._unsubscribeSharedCompositor = null;
        AVATAR_CANVASES.delete(this);
        if (this.canvas) {
            this.canvas.width = 0;
            this.canvas.height = 0;
        }
        this.spriteImage = null;
    }
}
