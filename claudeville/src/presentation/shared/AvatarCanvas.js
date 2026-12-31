import { avatarIdleCell } from '../character-mode/AgentLayerRecords.js';
/**
 * Shared character portrait canvas for Dashboard, Sidebar, Activity Panel, and Chronicle.
 */
import { getModelVisualIdentity, normalizeChiefOfStaffScope, providerPaletteKey } from './ModelVisualIdentity.js';
import { agentTrimAccent } from './TeamColor.js';
import { applyPaletteSwap, paletteSwapColors, parseTrimColor, robeShifts, variantIndex } from '../../domain/utils/PaletteSwap.js';
import { Compositor, agentPaletteVariant, resolveHeadAccessory } from '../character-mode/Compositor.js';
import { ART_RAMPS } from '../../config/artPalette.js';

let SPRITE_METADATA_PROMISE = null;
let SPRITE_ASSET_VERSION = '2026-04-26-visual-revamp'; // overwritten asynchronously on first load
// Portrait entries resolved from the manifest: spriteId -> { crop, bust, alert, celebrate, face, paletteSource }.
let PORTRAIT_ENTRIES = new Map();
let MANIFEST_PALETTES = {};
const AVATAR_CANVASES = new Set();
const RECOLORED_BUST_CACHE = new Map();
// 512 distinct 64 × 64 RGBA portraits use up to 8 MiB of pixel data.
const RECOLORED_BUST_CACHE_LIMIT = 512;

/**
 * The Global Chief of Staff's Neon body wears the Sovereign Alabaster-Gold
 * Livery (`PaletteSwap.js`). Every other rank, scope and model keeps its own.
 */
function wearsSovereignLivery(chiefOfStaffScope, identity) {
    return normalizeChiefOfStaffScope(chiefOfStaffScope) === 'global' && identity?.modelClass === 'neon';
}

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

// Chief of Staff portrait accent: a folded winglet in both top corners (three
// feathers under a leading edge: silver and electric cyan for a project,
// gold with cyan tips for global) and, for global, a three-gem crown pip on
// the top edge. One art pixel per symbol, 'o' is the ink keyline, '.' stays
// clear. A winglet keeps to the triangle the effort crest leaves free.
const COS_ACCENT_COLORS = Object.freeze({
    o: '#060402',
    S: '#d0e8f8',
    W: '#f2feff',
    C: '#54deff',
    D: '#208ab8',
    B: ART_RAMPS.trimGold[0],
    G: ART_RAMPS.trimGold[2],
    H: ART_RAMPS.trimGold[3],
    A: ART_RAMPS.trimGold[1],
    I: '#fff6d8',
});
const COS_ACCENT_STAMPS = Object.freeze({
    project: Object.freeze({
        corner: Object.freeze([
            'WSSSSSSo',
            'SoSoSoo.',
            'CoCoCo..',
            'CoCoDo..',
            'CoCoo...',
            'CoDo....',
            'Doo.....',
            'o.......',
        ]),
        cornerCompact: Object.freeze([
            'WSSSo',
            'SoSo.',
            'CoDo.',
            'Coo..',
            'Do...',
            'o....',
        ]),
    }),
    global: Object.freeze({
        corner: Object.freeze([
            'IHHHGGBo',
            'HoHoGoo.',
            'GoGoBo..',
            'GoGoBo..',
            'IoHoo...',
            'HoAo....',
            'Aoo.....',
            'o.......',
        ]),
        cornerCompact: Object.freeze([
            'IHHGo',
            'HoGo.',
            'GoBo.',
            'Ioo..',
            'Ao...',
            'o....',
        ]),
        crown: Object.freeze([
            '.o...o...o.',
            'oHo.oIo.oHo',
            'oGGoHIHoGGo',
            'oHGGGHGGGBo',
            'oBGIGAGIGBo',
            '.ooooooooo.',
        ]),
        crownCompact: Object.freeze([
            '.o.o.o.',
            'oHoIoHo',
            'oHGHGBo',
            '.ooooo.',
        ]),
    }),
});
const COS_ACCENT_CACHE = new Map();

/**
 * The accent for a `width` x `height` portrait box as `[x, y, '#rrggbb']` art
 * pixels, whole and opaque; empty for any other scope. `portraitRenderer.js`
 * paints the same list, so Hobotnica and the village show one crest.
 */
export function chiefOfStaffPortraitAccent(scope, width, height) {
    const stamps = COS_ACCENT_STAMPS[normalizeChiefOfStaffScope(scope)];
    if (!stamps) return [];
    const key = `${scope}|${width}x${height}`;
    const cached = COS_ACCENT_CACHE.get(key);
    if (cached) return cached;
    const compact = Math.min(width, height) < 48;
    const pixels = [];
    const stamp = (rows, left, mirrored = false) => {
        rows.forEach((row, y) => {
            for (let x = 0; x < row.length; x++) {
                const color = COS_ACCENT_COLORS[row[x]];
                if (color) pixels.push([left + (mirrored ? row.length - 1 - x : x), y, color]);
            }
        });
    };
    const corner = compact ? stamps.cornerCompact : stamps.corner;
    stamp(corner, 0);
    stamp(corner, width - corner[0].length, true);
    const crown = compact ? stamps.crownCompact : stamps.crown;
    if (crown) stamp(crown, Math.floor((width - crown[0].length) / 2));
    COS_ACCENT_CACHE.set(key, pixels);
    return pixels;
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

// Start on first use so a ready World can supply its parsed sprite manifest.
// Dashboard cards and Chronicle requests share both the in-flight load and
// the resulting portrait index, including when Dashboard starts on its own.
function loadSpriteMetadata() {
    return SPRITE_METADATA_PROMISE ??= initializeSpriteMetadata();
}

async function initializeSpriteMetadata() {
    let text = '';
    const portraits = new Map();
    let palettes = {};
    let assetVersion = null;
    try {
        let manifest = Compositor.shared()?.assets?.manifest;
        if (!manifest) {
            text = await fetch('assets/sprites/manifest.yaml').then(r => r.text());
            manifest = (await yamlParser())?.load(text);
        }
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
    const previousVersion = SPRITE_ASSET_VERSION;
    SPRITE_ASSET_VERSION = assetVersion;
    PORTRAIT_ENTRIES = portraits;
    MANIFEST_PALETTES = palettes || {};
    if (previousVersion !== assetVersion) RECOLORED_BUST_CACHE.clear();
    for (const avatar of AVATAR_CANVASES) {
        avatar._onSpriteMetadataLoaded(previousVersion !== assetVersion);
    }
}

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
    const envoy = Boolean(agent?.isRemote);
    const sovereign = wearsSovereignLivery(agent?.chiefOfStaffScope, identity);
    const livery = envoy || sovereign;
    if (!sheetSource && !livery) return bustImage;
    const trimRamp = compositor?.assets?.palettes?.[paletteKey]?.trim
        || MANIFEST_PALETTES?.[paletteKey]?.trim
        || null;
    const variant = agentPaletteVariant(agent?.id, agent?.model, providerKey);
    const index = variantIndex(variant);
    const teamTrim = agentTrimAccent(agent);
    const activeSource = robeShifts(index, sheetSource?.robeTurns)
        ? sheetSource
        : { trim: sheetSource?.trim };
    const explicitTrim = parseTrimColor(teamTrim);
    const colors = paletteSwapColors(activeSource, livery ? null : trimRamp, index, explicitTrim ? teamTrim : null);
    if (!livery && !colors.robe.length && !colors.trim.length) return bustImage;

    const key = `${bustPath}|${SPRITE_ASSET_VERSION}|${spriteId}|${paletteKey}|${index}|${teamTrim || ''}${sovereign ? '|sovereign' : envoy ? '|envoy' : ''}`;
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
        applyPaletteSwap(img.data, index, colors, { envoy, sovereign, width: w });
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
    isRemote = false,
    chiefOfStaffScope = null,
} = {}) {
    if (typeof Image !== 'function' || typeof document === 'undefined') return null;
    const identity = getModelVisualIdentity(model, effort, provider, id || null, { chiefOfStaffScope });
    const spriteId = identity?.spriteId;
    if (!spriteId) return null;
    await loadSpriteMetadata();
    const entry = PORTRAIT_ENTRIES.get(spriteId);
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
        agent: { id, model, effort, provider, agentColor, teamName, isRemote, chiefOfStaffScope },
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

// Crisp 12x12 hooded villager bust silhouette shown while sprites decode or if
// a character sheet is unavailable. Symbols map to palette slots:
// o = ink outline, r = cloak body, h = hood/shoulder highlight,
// d = hood shadow, e = subtle eye glint, t = collar/sash trim, a = clasp accent.
const FALLBACK_SILHOUETTE = Object.freeze([
    '.....oo.....',
    '....ohho....',
    '...ohrrho...',
    '..ohrrrrho..',
    '..orddddro..',
    '..oreddero..',
    '..orddddro..',
    '...otttto...',
    '..orrttrro..',
    '.ohrraarrho.',
    '.orrrttrrro.',
    '.orrrrrrrro.',
]);

function shadeHex(hex, factor, fallback) {
    if (typeof hex !== 'string') return fallback;
    const raw = hex.trim().replace(/^#/, '');
    const expanded = raw.length === 3
        ? raw[0] + raw[0] + raw[1] + raw[1] + raw[2] + raw[2]
        : raw;
    if (!/^[0-9a-f]{6}$/i.test(expanded)) return fallback;
    const value = Number.parseInt(expanded, 16);
    const scale = (channel) => Math.max(0, Math.min(255, Math.round(channel * factor)))
        .toString(16)
        .padStart(2, '0');
    return `#${scale((value >> 16) & 255)}${scale((value >> 8) & 255)}${scale(value & 255)}`;
}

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
    // The Sidebar's bust: the same 64x64 sheet, shown at 32 CSS px. Its Chief
    // of Staff accent is drawn 2x so no pixel of it is lost at DPR 1.
    roster: { w: 64, h: 64, bodyW: 64, bodyH: 64, portraitW: 64, portraitH: 64, crisp: true, cropScale: 2, accentScale: 2 },
});

export class AvatarCanvas {
    // size: 'niche' (44x40 Dashboard row) | 'nicheRoomy' (64x64 roomy
    // Dashboard row) | 'chip' (26x26 child strip) | 'hero' (96x96 Dashboard
    // call card / selected detail) | 'sheet' (64x64 Activity Panel) |
    // 'roster' (64x64 Sidebar row, shown at half size).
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
        this._unsubscribeSharedCompositor = null;
        loadSpriteMetadata();
        this.draw();
        // Register only after the initial draw() succeeds so a broken canvas or
        // bad draw never leaks an orphaned instance into AVATAR_CANVASES.
        AVATAR_CANVASES.add(this);
        // 1.7 — redraw once the world's shared Compositor registers (avatars
        // can be created before the world renderer boots); the composited
        // path replaces the raw-sheet fallback on the next draw.
        if (!Compositor.shared()) {
            this._unsubscribeSharedCompositor = Compositor.onSharedAvailable(() => {
                if (AVATAR_CANVASES.has(this)) this.redraw();
            });
        }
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
        const app = this.agent?.appearance || {};
        const identity = getModelVisualIdentity(
            this.agent?.model,
            this.agent?.effort,
            this.agent?.provider,
            this.agent?.id,
            { chiefOfStaffScope: this.agent?.chiefOfStaffScope },
        );
        const accent = identity.accent?.[0] || app.skin;

        const key = this._renderKey(identity, app);
        if (this._paintedKey !== null && this._paintedKey === key) return;
        this._paintedKey = key;

        ctx.clearRect(0, 0, w, h);
        ctx.imageSmoothingEnabled = false;

        if (!this._drawGeneratedSprite(ctx, identity, accent)) {
            this._drawFallbackSilhouette(ctx, identity, app);
        }
        this._drawChiefOfStaffAccent(ctx, identity.chiefOfStaffScope);
    }

    _drawChiefOfStaffAccent(ctx, scope) {
        if (!scope) return;
        const px = AVATAR_SIZES[this.size].accentScale || 1;
        for (const [x, y, color] of chiefOfStaffPortraitAccent(scope, this.canvas.width / px, this.canvas.height / px)) {
            ctx.fillStyle = color;
            ctx.fillRect(x * px, y * px, px, px);
        }
    }

    _drawFallbackSilhouette(ctx, identity, app) {
        const w = this.canvas.width;
        const h = this.canvas.height;
        if (w <= 0 || h <= 0) return;
        const providerKey = providerPaletteKey(this.agent);
        const paletteKey = identity.paletteKey || providerKey;
        const baseTint = identity.trim?.[0]
            || MANIFEST_PALETTES?.[paletteKey]?.trim?.[0]
            || app?.shirt
            || '#8b8b9e';
        const trimTint = this._teamTrimAccent() || baseTint;
        const accentTint = identity.accent?.[0] || trimTint;
        const palette = {
            o: '#1b1410',
            d: '#241b16',
            r: shadeHex(baseTint, 0.56, '#4f463e'),
            h: shadeHex(baseTint, 0.80, '#73685c'),
            t: trimTint,
            a: accentTint,
            e: shadeHex(accentTint, 0.92, '#efe3c6'),
        };
        const rows = FALLBACK_SILHOUETTE.length;
        const cols = FALLBACK_SILHOUETTE[0].length;
        const px = Math.max(1, Math.floor(Math.min(w / cols, h / rows)));
        const ox = Math.floor((w - cols * px) / 2);
        const oy = Math.max(0, h - rows * px);
        for (let row = 0; row < rows; row++) {
            const line = FALLBACK_SILHOUETTE[row];
            let col = 0;
            while (col < cols) {
                const sym = line[col];
                let end = col + 1;
                while (end < cols && line[end] === sym) end++;
                const color = palette[sym];
                if (color) {
                    ctx.fillStyle = color;
                    ctx.fillRect(ox + col * px, oy + row * px, (end - col) * px, px);
                }
                col = end;
            }
        }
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
                accessory, this._teamTrimAccent(), {
                    envoy: Boolean(this.agent?.isRemote),
                    sovereign: wearsSovereignLivery(this.agent?.chiefOfStaffScope, identity),
                });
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
            identity.chiefOfStaffScope || '',
            this._paletteVariant(providerPaletteKey(this.agent)),
            this._teamTrimAccent() || '',
            wearsSovereignLivery(this.agent?.chiefOfStaffScope, identity) ? 'sovereign' : this.agent?.isRemote ? 'envoy' : '',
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

    /**
     * Effort-aura color for the hero portrait frame (#46): the agent's model
     * accent, escalating with reasoning effort tier. Falls back to gold.
     */
    auraColor() {
        const identity = getModelVisualIdentity(
            this.agent?.model,
            this.agent?.effort,
            this.agent?.provider,
            null,
            { chiefOfStaffScope: this.agent?.chiefOfStaffScope },
        );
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
