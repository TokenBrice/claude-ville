// Provider-native behind-head effort regalia for DeepSeek, Gemini (non-Neon),
// Grok, Codex, Z.ai (GLM), and Kimi (Moonshot) models. Replaces the generic yellow head crown
// (`overlay.accessory.effort{Xhigh,Max,Ultra}`) at apex reasoning tiers
// (`xhigh`, `max`, `ultra`) with NB3-authored pixel-art behind-head halos
// (`overlay.effort.<family>.<tier>.png` + `.emissive.png` sidecars) riding
// Layer 1 behind the head and shoulders on Canvas 2D, WebGL2, and WebGPU.

import anchors from '../../../assets/sprites/characters/anchors.json' with { type: 'json' };

export const PROVIDER_REGALIA_ID_PREFIX = 'provider-regalia:';

export const PROVIDER_REGALIA_FAMILIES = Object.freeze([
    'deepseek',
    'gemini',
    'grok',
    'codex',
    'zai',
    'kimi',
]);

export const PROVIDER_REGALIA_TIERS = Object.freeze({
    xhigh: Object.freeze({ size: 33, ringRadius: 12.6, ringBand: 0.58, innerRadius: 0 }),
    max: Object.freeze({ size: 41, ringRadius: 15.0, ringBand: 0.64, innerRadius: 11.8 }),
    ultra: Object.freeze({ size: 47, ringRadius: 16.8, ringBand: 0.68, innerRadius: 13.4 }),
});

// Explicit literal overlay IDs registered in manifest.yaml (`statusOverlays`).
// Keeping them as static literals guarantees `manifest-id-audit.mjs` and
// `manifest-validator.mjs` verify every authored PNG and emissive sidecar.
export const PROVIDER_REGALIA_OVERLAY_IDS = Object.freeze({
    deepseek: Object.freeze({
        xhigh: 'overlay.effort.deepseek.xhigh',
        max: 'overlay.effort.deepseek.max',
        ultra: 'overlay.effort.deepseek.ultra',
    }),
    gemini: Object.freeze({
        xhigh: 'overlay.effort.gemini.xhigh',
        max: 'overlay.effort.gemini.max',
        ultra: 'overlay.effort.gemini.ultra',
    }),
    grok: Object.freeze({
        xhigh: 'overlay.effort.grok.xhigh',
        max: 'overlay.effort.grok.max',
        ultra: 'overlay.effort.grok.ultra',
    }),
    codex: Object.freeze({
        xhigh: 'overlay.effort.codex.xhigh',
        max: 'overlay.effort.codex.max',
        ultra: 'overlay.effort.codex.ultra',
    }),
    zai: Object.freeze({
        xhigh: 'overlay.effort.zai.xhigh',
        max: 'overlay.effort.zai.max',
        ultra: 'overlay.effort.zai.ultra',
    }),
    kimi: Object.freeze({
        xhigh: 'overlay.effort.kimi.xhigh',
        max: 'overlay.effort.kimi.max',
        ultra: 'overlay.effort.kimi.ultra',
    }),
});

// Per-sprite head center Y in 92px authored cell coordinates so each provider
// halo frames hoods, kasa hats, helms, berets, and crowns tightly across all 8
// directions and action poses without colliding with raised limbs.
export const PROVIDER_REGALIA_HEAD_Y = Object.freeze({
    // DeepSeek
    'agent.deepseek.pro': 27,
    'agent.deepseek.pro.b': 27,
    'agent.deepseek.flash': 28,
    'agent.deepseek.flash.b': 24,
    'agent.deepseek.flash.c': 21,
    'agent.deepseek.flash.high': 27,
    'agent.deepseek.flash.high.b': 23,
    'agent.deepseek.flash.xhigh': 27,
    'agent.deepseek.flash.xhigh.b': 23,
    // Gemini (non-Neon; Neon uses NeonEffortPrism)
    'agent.gemini.carbon': 28,
    'agent.gemini.carbon.b': 28,
    'agent.gemini.argon': 28,
    'agent.gemini.argon.b': 28,
    'agent.gemini.helium': 28,
    'agent.gemini.hydrogen': 27,
    'agent.gemini.hydrogen.b': 27,
    'agent.gemini.flash': 28,
    'agent.gemini.base': 28,
    // Grok
    'agent.grok.base': 27,
    'agent.grok.base.b': 27,
    // Codex
    'agent.codex.gpt6astra': 26,
    'agent.codex.gpt6astra.b': 27,
    'agent.codex.gpt6astra.c': 20,
    'agent.codex.gpt56sol': 26,
    'agent.codex.gpt56sol.b': 26,
    'agent.codex.gpt56sol.c': 31,
    'agent.codex.gpt56terra': 27,
    'agent.codex.gpt56luna': 27,
    'agent.codex.gpt56luna.b': 27,
    'agent.codex.default': 28,
    'agent.codex.default.b': 28,
    // Z.ai (GLM): bald sage, kasa-hat wanderer, cropped-hair flash runner
    'agent.zai.glm': 28,
    'agent.zai.glm.b': 27,
    'agent.zai.flash': 28,
    // Kimi (Moonshot)
    'agent.kimi.base': 29,
});

const PROVIDER_REGALIA_MATERIAL_NAME = Object.freeze({
    deepseek: 'glass-rune',
    gemini: 'glass-rune',
    grok: 'glass-rune',
    codex: 'metal',
    zai: 'metal',
    kimi: 'glass-rune',
});

// Fallback pixel palettes used only before the NB3 PNGs decode or in headless
// canvas-stub unit tests; match the exact authored NB3 palettes and emission
// caps (strictly below action-needed Tier-A marks, dark ink never emits).
const PROVIDER_REGALIA_PALETTES = Object.freeze({
    deepseek: Object.freeze({
        ink: '#060402',
        deep: '#263862',
        mid: '#369c86',
        bright: '#92ecd4',
        core: '#e2fcf4',
        rune: '#56ccae',
    }),
    gemini: Object.freeze({
        ink: '#060402',
        deep: '#425498',
        mid: '#4ea8d8',
        bright: '#7ed6f6',
        core: '#eafaff',
        rune: '#caa8f8',
    }),
    grok: Object.freeze({
        ink: '#060402',
        deep: '#343848',
        mid: '#b23a1c',
        bright: '#e87226',
        core: '#fef2ce',
        rune: '#f8ba52',
    }),
    codex: Object.freeze({
        ink: '#060402',
        deep: '#9a682a',
        mid: '#d49e3e',
        bright: '#f2cc68',
        core: '#fef4d4',
        rune: '#6ae0da',
    }),
    zai: Object.freeze({
        ink: '#060402',
        deep: '#92301c',
        mid: '#c84a26',
        bright: '#dca040',
        core: '#f6dc98',
        rune: '#ee7a32',
    }),
    kimi: Object.freeze({
        ink: '#060402',
        deep: '#6c5a84',
        mid: '#8eb2c8',
        bright: '#c4dcea',
        core: '#f0f4fa',
        rune: '#e48eae',
    }),
});

const EMISSION_ALPHA_BY_TIER = Object.freeze({
    xhigh: Object.freeze({ deep: 0.12, mid: 0.24, bright: 0.34, rune: 0.38, core: 0.44 }),
    max: Object.freeze({ deep: 0.14, mid: 0.30, bright: 0.40, rune: 0.44, core: 0.50 }),
    ultra: Object.freeze({ deep: 0.16, mid: 0.34, bright: 0.44, rune: 0.48, core: 0.54 }),
});

const DEFAULT_HEAD_Y = 27;
const HOVER_PERIOD_MS = 2800;

const CARDINALS = Object.freeze([
    [0, -1],
    [1, 0],
    [-1, 0],
    [0, 1],
]);

const DIAGONALS = Object.freeze([
    [-1, -1],
    [1, -1],
    [-1, 1],
    [1, 1],
]);

const ULTRA_MOTES = Object.freeze([
    [-18, -11],
    [18, -11],
    [-18, 11],
    [18, 11],
]);

const fallbackStampCache = new Map();

function hexRgb(hex) {
    const n = parseInt(hex.slice(1), 16);
    return `${n >> 16}, ${(n >> 8) & 255}, ${n & 255}`;
}

function phaseHash(text) {
    let hash = 2166136261;
    const value = String(text ?? '');
    for (let i = 0; i < value.length; i++) {
        hash = Math.imul(hash ^ value.charCodeAt(i), 16777619);
    }
    return hash >>> 0;
}

export function providerEffortRegaliaFamily(identity) {
    if (!identity) return null;
    if (typeof identity === 'string') {
        const key = identity.toLowerCase();
        return PROVIDER_REGALIA_FAMILIES.includes(key) ? key : null;
    }
    const paletteKey = String(identity.paletteKey || '').toLowerCase();
    const modelClass = String(identity.modelClass || '').toLowerCase();
    if (paletteKey === 'deepseek') return 'deepseek';
    if (paletteKey === 'grok') return 'grok';
    if (paletteKey === 'codex') return 'codex';
    if (paletteKey === 'zai') return 'zai';
    if (paletteKey === 'kimi') return 'kimi';
    if (paletteKey === 'gemini' && modelClass !== 'neon') return 'gemini';
    return null;
}

function providerEffortRegaliaTier(effortTier) {
    const tier = String(effortTier || '').toLowerCase();
    return Object.prototype.hasOwnProperty.call(PROVIDER_REGALIA_TIERS, tier) ? tier : null;
}

export function providerEffortRegaliaOverlayId(identityOrFamily, effortTier) {
    const family = providerEffortRegaliaFamily(identityOrFamily);
    const tier = providerEffortRegaliaTier(effortTier);
    if (!family || !tier) return null;
    return PROVIDER_REGALIA_OVERLAY_IDS[family]?.[tier] || null;
}

const DIR_BY_INDEX = Object.freeze(['s', 'se', 'e', 'ne', 'n', 'nw', 'w', 'sw']);
const DIR_ALIASES = Object.freeze({
    s: 's', south: 's',
    se: 'se', 'south-east': 'se', southeast: 'se',
    e: 'e', east: 'e',
    ne: 'ne', 'north-east': 'ne', northeast: 'ne',
    n: 'n', north: 'n',
    nw: 'nw', 'north-west': 'nw', northwest: 'nw',
    w: 'w', west: 'w',
    sw: 'sw', 'south-west': 'sw', southwest: 'sw',
});

function normalizeAnchorDir(direction) {
    if (typeof direction === 'number' && Number.isInteger(direction)) {
        return DIR_BY_INDEX[((direction % 8) + 8) % 8] || 's';
    }
    const raw = String(direction || '').trim().toLowerCase();
    return DIR_ALIASES[raw] || 's';
}

// All three effort marks use the drawn cell's facing and group-local frame.
export function effortHeadApex(spriteId, group, direction, frame = 0) {
    const frames = anchors.models[spriteId]?.headApex?.[group]?.[normalizeAnchorDir(direction)];
    if (!frames?.length) return null;
    return frames[Math.max(0, Math.min(frames.length - 1, Math.floor(Number(frame) || 0)))] || null;
}

export function effortHeadDelta(spriteId, group, direction, frame, axis) {
    const idle = effortHeadApex(spriteId, 'idle', direction);
    const pose = effortHeadApex(spriteId, group, direction, frame);
    return idle && pose ? pose[axis] - idle[axis] : 0;
}

export function effortHeadOffsetX(spriteId, poseGroup = null, direction = null, poseFrame = 0, cellSize = 92) {
    const delta = effortHeadDelta(spriteId, poseGroup, direction, poseFrame, 0);
    return Math.round(Number.isFinite(cellSize) && cellSize > 0 && cellSize !== 92 ? (delta * cellSize) / 92 : delta);
}

// Shared behind-head placement for Layer 1 effort regalia (Claude arcane halos
// and provider-native regalia): tracks horizontal head lean via anchors.json
// `headApex` and centers the stamp on the calibrated head center Y.
export function behindHeadEffortOrigin(
    dx,
    dy,
    cellSize,
    spriteId,
    headCenterY,
    width,
    height,
    poseGroup = null,
    direction = null,
    poseFrame = 0,
) {
    const centerX = Math.round(dx + cellSize / 2) + effortHeadOffsetX(spriteId, poseGroup, direction, poseFrame, cellSize);
    return {
        x: centerX - (width >> 1),
        baseY: Math.round(dy + headCenterY) - (height >> 1),
    };
}

export function providerEffortRegaliaHeadCenterY(
    spriteId,
    bounds = null,
    cellSize = 92,
    poseGroup = null,
    direction = null,
    poseFrame = 0,
) {
    const key = String(spriteId || '');
    let authored = Object.prototype.hasOwnProperty.call(PROVIDER_REGALIA_HEAD_Y, key)
        ? PROVIDER_REGALIA_HEAD_Y[key]
        : (bounds && Number.isFinite(bounds.minY) ? Math.round(bounds.minY + 11) : DEFAULT_HEAD_Y);
    authored += effortHeadDelta(key, poseGroup, direction, poseFrame, 1);
    if (Number.isFinite(cellSize) && cellSize > 0 && cellSize !== 92) {
        return Math.round((authored * cellSize) / 92);
    }
    return authored;
}

// Gentle deterministic 1-texel vertical levitation on the shared motion clock,
// seeded per agent so neighbouring agents never bob in lockstep. Static (0)
// under reduced motion.
export function providerEffortRegaliaHoverLift(agentId, motionTimeMs = 0, animated = true) {
    if (!animated) return 0;
    const t = Number(motionTimeMs);
    if (!Number.isFinite(t)) return 0;
    const offset = phaseHash(agentId) % HOVER_PERIOD_MS;
    const phase = ((t + offset) % HOVER_PERIOD_MS) / HOVER_PERIOD_MS;
    return Math.sin(phase * Math.PI * 2) > 0.35 ? -1 : 0;
}

// Deterministic symmetric fallback grid per (family, tier) for instant
// first-frame drawing before async PNG load and headless unit testing.
export function buildProviderRegaliaFallbackGrid(family, tier) {
    const fam = providerEffortRegaliaFamily(family);
    const t = providerEffortRegaliaTier(tier);
    if (!fam || !t) return null;
    const spec = PROVIDER_REGALIA_TIERS[t];
    const { size, ringRadius, ringBand, innerRadius } = spec;
    const cx = size >> 1;
    const cy = size >> 1;
    const grid = new Map();
    const keyOf = (x, y) => y * size + x;
    const setCode = (x, y, code) => {
        if (x < 0 || y < 0 || x >= size || y >= size) return;
        grid.set(keyOf(x, y), code);
    };

    for (let y = 0; y < size; y++) {
        for (let x = 0; x < size; x++) {
            const dx = x - cx;
            const dy = y - cy;
            const d = Math.hypot(dx, dy);
            const light = -(dx + dy) / (ringRadius * Math.SQRT2);

            if (Math.abs(d - ringRadius) <= ringBand) {
                let code;
                if (fam === 'grok') {
                    code = (Math.abs(dx) <= 1 || Math.abs(dy) <= 1) ? 'bright' : 'deep';
                } else if (Math.abs(dx) <= 1 || Math.abs(dy) <= 1) {
                    code = 'core';
                } else if (light > 0.22) {
                    code = 'bright';
                } else if (light < -0.45) {
                    code = 'deep';
                } else {
                    code = 'mid';
                }
                setCode(x, y, code);
            } else if (innerRadius > 0 && Math.abs(d - innerRadius) <= 0.48) {
                const ang = Math.atan2(dy, dx);
                const spokes = fam === 'codex' || fam === 'zai' ? 12 : fam === 'gemini' || fam === 'kimi' ? 8 : 16;
                const sector = ((ang + Math.PI) / (Math.PI * 2)) * spokes;
                const nearest = Math.round(sector);
                if (Math.abs(sector - nearest) < (t === 'ultra' ? 0.30 : 0.22)) {
                    setCode(x, y, (Math.abs(nearest) & 1) === 0 ? 'rune' : 'bright');
                }
            }
        }
    }

    const rInt = Math.round(ringRadius);
    const diag = Math.round(ringRadius * Math.SQRT1_2);
    const reach = t === 'ultra' ? 4 : t === 'max' ? 3 : 2;
    for (const [ux, uy] of CARDINALS) {
        const bx = cx + ux * rInt;
        const by = cy + uy * rInt;
        setCode(bx, by, 'core');
        for (let step = 1; step <= reach; step++) {
            setCode(bx + ux * step, by + uy * step, step === 1 ? 'core' : (step === reach ? 'mid' : 'bright'));
        }
        setCode(bx + uy, by + ux, 'rune');
        setCode(bx - uy, by - ux, 'rune');
    }
    const diagReach = t === 'ultra' ? 3 : t === 'max' ? 2 : 1;
    for (const [dxS, dyS] of DIAGONALS) {
        const x0 = cx + dxS * diag;
        const y0 = cy + dyS * diag;
        setCode(x0, y0, fam === 'gemini' ? 'core' : 'rune');
        for (let step = 1; step <= diagReach; step++) {
            setCode(x0 + dxS * step, y0 + dyS * step, step === diagReach ? 'rune' : 'bright');
        }
    }
    if (t === 'ultra') {
        for (const [mx, my] of ULTRA_MOTES) {
            setCode(cx + mx, cy + my, 'core');
        }
    }

    // Crisp 1px non-emissive outer dark keyline.
    const luminous = Array.from(grid.keys());
    const inkCells = [];
    const seenInk = new Set();
    for (const packed of luminous) {
        const x = packed % size;
        const y = (packed / size) | 0;
        const d0 = Math.hypot(x - cx, y - cy);
        for (const [ox, oy] of CARDINALS) {
            const nx = x + ox;
            const ny = y + oy;
            if (nx < 0 || ny < 0 || nx >= size || ny >= size) continue;
            const nKey = keyOf(nx, ny);
            if (grid.has(nKey) || seenInk.has(nKey)) continue;
            const nd = Math.hypot(nx - cx, ny - cy);
            if (nd >= ringRadius - 0.35 || d0 > ringRadius + 1.5) {
                seenInk.add(nKey);
                inkCells.push(nKey);
            }
        }
    }
    for (const nKey of inkCells) grid.set(nKey, 'ink');
    return { size, cx, cy, grid };
}

function paintGrid(size, grid, colourFor) {
    const canvas = document.createElement('canvas');
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext('2d');
    for (const [packed, code] of grid) {
        const colour = colourFor(code);
        if (!colour) continue;
        const x = packed % size;
        const y = (packed / size) | 0;
        ctx.fillStyle = colour;
        ctx.fillRect(x, y, 1, 1);
    }
    return canvas;
}

function fallbackStamp(family, tier) {
    const cacheKey = `${family}:${tier}`;
    if (fallbackStampCache.has(cacheKey)) return fallbackStampCache.get(cacheKey);
    if (typeof document === 'undefined') return null;

    const built = buildProviderRegaliaFallbackGrid(family, tier);
    if (!built) return null;
    const palette = PROVIDER_REGALIA_PALETTES[family];
    const emission = EMISSION_ALPHA_BY_TIER[tier];

    const canvas = paintGrid(built.size, built.grid, (code) => palette[code] || null);
    canvas.__cvEmissive = paintGrid(built.size, built.grid, (code) => {
        if (family === 'grok' && code === 'deep') return null;
        const alpha = emission[code];
        return alpha ? `rgba(${hexRgb(palette[code])}, ${alpha})` : null;
    });
    canvas.__cvRegaliaKey = `${PROVIDER_REGALIA_ID_PREFIX}${family}:${tier}:fallback:1`;
    fallbackStampCache.set(cacheKey, canvas);
    return canvas;
}

// Resolve the behind-head regalia stamp for `(identityOrFamily, effortTier)`.
// Prefers the NB3-authored PNG (`overlay.effort.<family>.<tier>.png`) and its
// `.emissive.png` sidecar when loaded in `assets`, falling back seamlessly to
// the cached pixel-art stamp while assets stream in or in unit tests.
export function providerEffortRegaliaStamp(identityOrFamily, effortTier, assets = null) {
    const family = providerEffortRegaliaFamily(identityOrFamily);
    const tier = providerEffortRegaliaTier(effortTier);
    if (!family || !tier) return null;
    const overlayId = PROVIDER_REGALIA_OVERLAY_IDS[family]?.[tier] || null;
    const materialName = PROVIDER_REGALIA_MATERIAL_NAME[family] || 'glass-rune';

    const assetImg = overlayId ? assets?.get?.(overlayId) : null;
    if (assetImg && assetImg.width > 0 && assetImg.height > 0) {
        const emissive = assets?.getSidecar?.(overlayId, 'emissive')
            || assets?.getMaterialSidecar?.(overlayId, 'emissive')
            || null;
        return {
            family,
            tier,
            overlayId,
            source: assetImg,
            emissive,
            width: assetImg.width,
            height: assetImg.height,
            key: `${PROVIDER_REGALIA_ID_PREFIX}${family}:${tier}:asset:${assets?.assetVersion || 1}`,
            materialName,
            fromAsset: true,
        };
    }

    const fb = fallbackStamp(family, tier);
    if (!fb) return null;
    return {
        family,
        tier,
        overlayId,
        source: fb,
        emissive: fb.__cvEmissive || null,
        width: fb.width,
        height: fb.height,
        key: fb.__cvRegaliaKey,
        materialName,
        fromAsset: false,
    };
}

export function clearProviderEffortRegaliaCache() {
    fallbackStampCache.clear();
}
