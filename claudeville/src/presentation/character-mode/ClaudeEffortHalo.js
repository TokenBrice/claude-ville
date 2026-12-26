import { effortHeadDelta } from './ProviderEffortRegalia.js';

// Claude wizard effort language: instead of stamping the generic tall head
// effort crown over Claude wizards' hoods, pointed hats, or Fable's sovereign
// star-crown, Claude wizard models (Mythos, Fable, Opus, Sonnet — excluding
// Haiku) express apex reasoning effort (`xhigh`, `max`, `ultra`) through a
// crisp pixel-art arcane halo behind the head and upper shoulders (Layer 1,
// behind the body, with its own `__cvEmissive` companion so Canvas 2D,
// WebGL2, and WebGPU render the identical stamp).

export const CLAUDE_HALO_ID_PREFIX = 'claude-halo:';

// Per-sprite head center Y in 92px authored cell coordinates so the halo
// frames each wizard's hood, crown, or pointed hat tightly across all 8
// directions and action poses without jumping onto raised staves or hands.
export const CLAUDE_HALO_HEAD_Y = Object.freeze({
    'agent.claude.mythos': 29,
    'agent.claude.fable': 26,
    'agent.claude.fable.b': 28,
    'agent.claude.fable.c': 25,
    'agent.claude.opus': 26,
    'agent.claude.opus.b': 28,
    'agent.claude.sonnet': 27,
});

const DEFAULT_HEAD_Y = 27;

// Harmonized per-model-class arcane ramps: dark outer keyline (never emits),
// deep metallic shade, burnished main ring, bright highlight, starlight core,
// and each wizard family's signature arcane rune jewel accent.
export const CLAUDE_HALO_PALETTES = Object.freeze({
    mythos: Object.freeze({
        ink: '#281616',
        deep: '#b85c3a',
        mid: '#ee9d6d',
        bright: '#ffd7a8',
        core: '#fff6e6',
        rune: '#ffb8a0',
    }),
    fable: Object.freeze({
        ink: '#26182e',
        deep: '#b37d44',
        mid: '#efc676',
        bright: '#ffebb8',
        core: '#fff8fc',
        rune: '#ffd6f0',
    }),
    opus: Object.freeze({
        ink: '#1e1932',
        deep: '#b37a36',
        mid: '#ebb754',
        bright: '#ffe7a8',
        core: '#fff9e6',
        rune: '#c8a3ff',
    }),
    sonnet: Object.freeze({
        ink: '#1c1c36',
        deep: '#7d68c2',
        mid: '#b7a4ff',
        bright: '#e6dcff',
        core: '#f7f4ff',
        rune: '#f2d36b',
    }),
    default: Object.freeze({
        ink: '#281c18',
        deep: '#b37732',
        mid: '#ebb754',
        bright: '#fae174',
        core: '#fff9df',
        rune: '#ffe39a',
    }),
});

export const CLAUDE_HALO_TIERS = Object.freeze({
    xhigh: Object.freeze({ size: 33, ringRadius: 12.6, ringBand: 0.56, innerRadius: 0 }),
    max: Object.freeze({ size: 41, ringRadius: 15.0, ringBand: 0.62, innerRadius: 12.2 }),
    ultra: Object.freeze({ size: 47, ringRadius: 16.8, ringBand: 0.68, innerRadius: 13.5 }),
});

// Emission alpha per semantic pixel code, scaling gently across apex tiers
// while staying strictly below action-needed Tier A marks. Dark outer keyline
// (`ink`) never emits so silhouette contrast holds day and night.
const EMISSION_ALPHA_BY_TIER = Object.freeze({
    xhigh: Object.freeze({ deep: 0.14, mid: 0.28, bright: 0.36, rune: 0.40, core: 0.46 }),
    max: Object.freeze({ deep: 0.16, mid: 0.34, bright: 0.42, rune: 0.46, core: 0.52 }),
    ultra: Object.freeze({ deep: 0.18, mid: 0.40, bright: 0.46, rune: 0.50, core: 0.56 }),
});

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
    [-18, -10],
    [18, -10],
    [-11, -18],
    [11, -18],
]);

const HOVER_PERIOD_MS = 2600;
const stampCache = new Map();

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

export function isClaudeWizardIdentity(identity) {
    if (!identity) return false;
    return identity.paletteKey === 'claude' && String(identity.modelClass || '').toLowerCase() !== 'haiku';
}

function claudeEffortHaloTier(effortTier) {
    const tier = String(effortTier || '').toLowerCase();
    return Object.prototype.hasOwnProperty.call(CLAUDE_HALO_TIERS, tier) ? tier : null;
}

export function claudeHaloPaletteKey(modelClass) {
    const cls = String(modelClass || '').toLowerCase();
    return Object.prototype.hasOwnProperty.call(CLAUDE_HALO_PALETTES, cls) ? cls : 'default';
}

export function claudeHaloHeadCenterY(spriteId, bounds = null, cellSize = 92, group = null, direction = null, frame = 0) {
    const key = String(spriteId || '');
    let authored = Object.prototype.hasOwnProperty.call(CLAUDE_HALO_HEAD_Y, key)
        ? CLAUDE_HALO_HEAD_Y[key]
        : (bounds && Number.isFinite(bounds.minY) ? Math.round(bounds.minY + 10) : DEFAULT_HEAD_Y);
    authored += effortHeadDelta(key, group, direction, frame, 1);
    if (Number.isFinite(cellSize) && cellSize > 0 && cellSize !== 92) {
        return Math.round((authored * cellSize) / 92);
    }
    return authored;
}

// Gentle deterministic 1-texel vertical arcane levitation on the shared motion
// clock, seeded per agent so neighbouring Claude wizards never bob in lockstep.
// Static (`0`) under reduced motion.
export function claudeHaloHoverLift(agentId, motionTimeMs = 0, animated = true) {
    if (!animated) return 0;
    const t = Number(motionTimeMs);
    if (!Number.isFinite(t)) return 0;
    const offset = phaseHash(agentId) % HOVER_PERIOD_MS;
    const phase = ((t + offset) % HOVER_PERIOD_MS) / HOVER_PERIOD_MS;
    return Math.sin(phase * Math.PI * 2) > 0.35 ? -1 : 0;
}

// Build the integer pixel code grid for one tier (`ink`, `deep`, `mid`,
// `bright`, `core`, `rune`). Exported for unit verification and parity checks.
export function buildClaudeHaloGrid(tier) {
    const spec = CLAUDE_HALO_TIERS[tier];
    if (!spec) return null;
    const { size, ringRadius, ringBand, innerRadius } = spec;
    const cx = size >> 1;
    const cy = size >> 1;
    const grid = new Map();
    const keyOf = (x, y) => y * size + x;
    const setCode = (x, y, code) => {
        if (x < 0 || y < 0 || x >= size || y >= size) return;
        grid.set(keyOf(x, y), code);
    };

    // 1. Primary celestial ring + inner runic circle (`max` / `ultra`).
    for (let y = 0; y < size; y++) {
        for (let x = 0; x < size; x++) {
            const dx = x - cx;
            const dy = y - cy;
            const d = Math.hypot(dx, dy);
            // Warm upper-left key light matching ClaudeVille's authored lighting.
            const light = -(dx + dy) / (ringRadius * Math.SQRT2);

            if (Math.abs(d - ringRadius) <= ringBand) {
                let code;
                if (Math.abs(dx) <= 1 || Math.abs(dy) <= 1) {
                    code = (tier === 'xhigh' && light <= -0.25) ? 'bright' : 'core';
                } else if (light > (tier === 'ultra' ? 0.15 : tier === 'max' ? 0.25 : 0.30)) {
                    code = 'bright';
                } else if (light < (tier === 'ultra' ? -0.50 : -0.45)) {
                    code = 'deep';
                } else {
                    code = 'mid';
                }
                setCode(x, y, code);
            } else if (tier === 'ultra' && innerRadius > 0 && Math.abs(d - innerRadius) <= 0.48) {
                const ang = Math.atan2(dy, dx);
                const sector = ((ang + Math.PI) / (Math.PI * 2)) * 16;
                const nearest = Math.round(sector);
                if (Math.abs(sector - nearest) < 0.28) {
                    setCode(x, y, (Math.abs(nearest) & 1) === 0 ? 'rune' : 'bright');
                }
            }
        }
    }

    // Exact 12-point symmetric inner rune dots for `max`.
    if (tier === 'max' && innerRadius > 0) {
        for (let i = 0; i < 12; i++) {
            const theta = (i * Math.PI * 2) / 12;
            const rx = cx + Math.round(Math.cos(theta) * innerRadius);
            const ry = cy + Math.round(Math.sin(theta) * innerRadius);
            setCode(rx, ry, 'rune');
        }
    }

    // 2. Cardinal & diagonal star-nodes / rays escalating cleanly across tiers.
    const rInt = Math.round(ringRadius);
    const diag = Math.round(ringRadius * Math.SQRT1_2);

    if (tier === 'xhigh') {
        for (const [ux, uy] of CARDINALS) {
            const bx = cx + ux * rInt;
            const by = cy + uy * rInt;
            setCode(bx, by, 'core');
            setCode(bx + ux, by + uy, 'bright');
            setCode(bx + uy, by + ux, 'bright');
            setCode(bx - uy, by - ux, 'bright');
        }
        for (const [dxS, dyS] of DIAGONALS) {
            setCode(cx + dxS * diag, cy + dyS * diag, 'rune');
        }
    } else if (tier === 'max') {
        for (const [ux, uy] of CARDINALS) {
            const bx = cx + ux * rInt;
            const by = cy + uy * rInt;
            setCode(bx - ux, by - uy, 'bright');
            setCode(bx, by, 'core');
            setCode(bx + ux, by + uy, 'core');
            setCode(bx + ux * 2, by + uy * 2, 'bright');
            setCode(bx + ux * 3, by + uy * 3, 'mid');
            setCode(bx + uy, by + ux, 'bright');
            setCode(bx - uy, by - ux, 'bright');
            setCode(bx + ux + uy, by + uy + ux, 'rune');
            setCode(bx + ux - uy, by + uy - ux, 'rune');
        }
        for (const [dxS, dyS] of DIAGONALS) {
            const x0 = cx + dxS * diag;
            const y0 = cy + dyS * diag;
            setCode(x0, y0, 'core');
            setCode(x0 + dxS, y0 + dyS, 'bright');
            setCode(x0 + dxS * 2, y0 + dyS * 2, 'rune');
        }
    } else if (tier === 'ultra') {
        for (const [ux, uy] of CARDINALS) {
            const bx = cx + ux * rInt;
            const by = cy + uy * rInt;
            setCode(bx - ux, by - uy, 'core');
            setCode(bx, by, 'core');
            setCode(bx + ux, by + uy, 'core');
            setCode(bx + ux * 2, by + uy * 2, 'core');
            setCode(bx + ux * 3, by + uy * 3, 'bright');
            setCode(bx + ux * 4, by + uy * 4, 'mid');
            setCode(bx + uy, by + ux, 'core');
            setCode(bx - uy, by - ux, 'core');
            setCode(bx + ux + uy, by + uy + ux, 'bright');
            setCode(bx + ux - uy, by + uy - ux, 'bright');
            setCode(bx + uy * 2, by + ux * 2, 'rune');
            setCode(bx - uy * 2, by - ux * 2, 'rune');
        }
        for (const [dxS, dyS] of DIAGONALS) {
            const x0 = cx + dxS * diag;
            const y0 = cy + dyS * diag;
            setCode(x0, y0, 'core');
            setCode(x0 + dxS, y0 + dyS, 'core');
            setCode(x0 + dxS * 2, y0 + dyS * 2, 'bright');
            setCode(x0 + dxS * 3, y0 + dyS * 3, 'rune');
            setCode(x0 + dxS, y0, 'bright');
            setCode(x0, y0 + dyS, 'bright');
        }
        for (const [mx, my] of ULTRA_MOTES) {
            setCode(cx + mx, cy + my, 'core');
        }
    }

    // 3. Crisp 1px dark outer keyline along outer ring perimeter, rays, and
    // detached starlight motes so the halo reads cleanly over bright daytime
    // stone while keeping the inner ring airy.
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

export function claudeEffortHaloStamp(effortTier, modelClass = 'default') {
    const tier = claudeEffortHaloTier(effortTier);
    if (!tier) return null;
    const paletteKey = claudeHaloPaletteKey(modelClass);
    const cacheKey = `${paletteKey}:${tier}`;
    if (stampCache.has(cacheKey)) return stampCache.get(cacheKey);
    if (typeof document === 'undefined') return null;

    const built = buildClaudeHaloGrid(tier);
    if (!built) return null;
    const palette = CLAUDE_HALO_PALETTES[paletteKey];
    const emission = EMISSION_ALPHA_BY_TIER[tier];

    const canvas = paintGrid(built.size, built.grid, code => palette[code] || null);
    canvas.__cvEmissive = paintGrid(built.size, built.grid, code => {
        const alpha = emission[code];
        return alpha ? `rgba(${hexRgb(palette[code])}, ${alpha})` : null;
    });
    canvas.__cvHaloKey = `${CLAUDE_HALO_ID_PREFIX}${paletteKey}:${tier}:1`;
    stampCache.set(cacheKey, canvas);
    return canvas;
}

export function clearClaudeHaloStampCache() {
    stampCache.clear();
}
