// Neon-native effort language: instead of stamping the generic chess-rook
// effort crown over Neon's authored diadem/prism-arcs or hooded inquisitor
// silhouette, Neon expresses reasoning effort through two cohesive cues:
//   1. Its authored emissive sidecars (`prism-arcs` / `lumen-core`) scale
//      from calm cyan at low effort to full overdrive at xhigh/max/ultra.
//   2. Apex tiers (`xhigh`, `max`, `ultra`) float a compact starlight-cyan
//      crystal prism above the head (with its own `__cvEmissive` companion so
//      Canvas 2D, WebGL2, and WebGPU render the identical pixel stamp).

import { effortHeadApex } from './ProviderEffortRegalia.js';
import { ART_RAMPS } from '../../config/artPalette.js';

export const NEON_PRISM_ID_PREFIX = 'neon-prism:';
export const NEON_PRISM_GAP = 2;

// Track the head horizontally even when a raised hand is higher. Only the
// equipped hat can lift the prism above the tracked apex.
export function neonPrismApex(spriteId, group, direction, frame, cellSize, bounds, hat = null) {
    const apex = effortHeadApex(spriteId, group, direction, frame);
    const x = apex ? apex[0] * cellSize / 92 : cellSize / 2;
    const y = apex ? apex[1] * cellSize / 92 : bounds.minY;
    return [x, hat ? Math.min(y, hat.opaqueTop ?? hat.y) : y];
}

const NEON_EMISSIVE_GATE_BY_TIER = Object.freeze({
    none: 0.42,
    minimal: 0.42,
    low: 0.42,
    medium: 0.64,
    high: 0.86,
    xhigh: 1.0,
    max: 1.0,
    ultra: 1.0,
});

// Neon crystal prism palette: dark obsidian-slate keyline (never emits),
// polished silver bevel, electric cyan facets, deep cerulean shadow, and a
// starlight-white core.
const PRISM_SILVER = '#d0e8f8';
const PRISM_CORE = '#f2feff';
const PRISM_CYAN = '#54deff';
const PRISM_DEEP = '#208ab8';

const EMISSION_ALPHA = Object.freeze({
    W: 0.52,
    C: 0.38,
    D: 0.22,
    S: 0.18,
});

// 7x9 faceted vertical prism (`xhigh`), 13x9 prism flanked by twin curved
// discharge micro-arcs (`max`), and 13x9 blazing starlight prism + white-tipped
// arcs (`ultra`). Every stamp shares a 1px dark keyline so it reads cleanly
// against both bright daytime flagstones and dark night stone.
export const NEON_PRISM_ROWS = Object.freeze({
    xhigh: Object.freeze([
        '...O...',
        '..OSO..',
        '..OWO..',
        '.OCWCO.',
        'OSWWWCO',
        '.OCWDO.',
        '..OCO..',
        '..ODO..',
        '...O...',
    ]),
    max: Object.freeze([
        '......O......',
        '.....OSO.....',
        '.O...OWO...O.',
        'OC..OCWCO..CO',
        'OS.OSWWWCO.CO',
        'OC..OCWDO..DO',
        '.O...OCO...O.',
        '.....ODO.....',
        '......O......',
    ]),
    ultra: Object.freeze([
        '......O......',
        '.....OSO.....',
        '.O..OSWSO..O.',
        'OW..OCWCO..WO',
        'OC.OSWWWCO.CO',
        'OC..OCWDO..DO',
        '.O...OCO...O.',
        '.....ODO.....',
        '......O......',
    ]),
});

const HOVER_PERIOD_MS = 2200;
const stampCache = new Map();

function hexRgb(hex) {
    const n = parseInt(hex.slice(1), 16);
    return `${n >> 16}, ${(n >> 8) & 255}, ${n & 255}`;
}

function paintRows(rows, colourFor) {
    const canvas = document.createElement('canvas');
    canvas.width = rows[0].length;
    canvas.height = rows.length;
    const ctx = canvas.getContext('2d');
    for (let y = 0; y < rows.length; y++) {
        const row = rows[y];
        for (let x = 0; x < row.length; x++) {
            const colour = colourFor(row[x]);
            if (!colour) continue;
            ctx.fillStyle = colour;
            ctx.fillRect(x, y, 1, 1);
        }
    }
    return canvas;
}

function phaseHash(text) {
    let hash = 2166136261;
    const value = String(text ?? '');
    for (let i = 0; i < value.length; i++) {
        hash = Math.imul(hash ^ value.charCodeAt(i), 16777619);
    }
    return hash >>> 0;
}

export function neonEmissiveGate(effortTier) {
    const tier = String(effortTier || '').toLowerCase();
    return NEON_EMISSIVE_GATE_BY_TIER[tier] ?? NEON_EMISSIVE_GATE_BY_TIER.none;
}

function neonEffortPrismTier(effortTier) {
    const tier = String(effortTier || '').toLowerCase();
    return Object.prototype.hasOwnProperty.call(NEON_PRISM_ROWS, tier) ? tier : null;
}

// Gentle deterministic 1-texel vertical levitation on the shared motion clock,
// seeded per agent so neighbouring Neon villagers never bob in lockstep.
// Static (`0`) under reduced motion.
export function neonPrismHoverLift(agentId, motionTimeMs = 0, animated = true) {
    if (!animated) return 0;
    const t = Number(motionTimeMs);
    if (!Number.isFinite(t)) return 0;
    const offset = phaseHash(agentId) % HOVER_PERIOD_MS;
    const phase = ((t + offset) % HOVER_PERIOD_MS) / HOVER_PERIOD_MS;
    return Math.sin(phase * Math.PI * 2) > 0.35 ? -1 : 0;
}

export function neonEffortPrismStamp(effortTier) {
    const tier = neonEffortPrismTier(effortTier);
    if (!tier) return null;
    if (stampCache.has(tier)) return stampCache.get(tier);
    if (typeof document === 'undefined') return null;
    const rows = NEON_PRISM_ROWS[tier];
    const albedo = {
        O: ART_RAMPS.slate[0],
        S: PRISM_SILVER,
        W: PRISM_CORE,
        C: PRISM_CYAN,
        D: PRISM_DEEP,
    };
    const canvas = paintRows(rows, code => albedo[code] || null);
    canvas.__cvEmissive = paintRows(rows, code => {
        const alpha = EMISSION_ALPHA[code];
        return alpha ? `rgba(${hexRgb(albedo[code])}, ${alpha})` : null;
    });
    canvas.__cvPrismKey = `neon-prism:${tier}:1`;
    stampCache.set(tier, canvas);
    return canvas;
}

export function clearNeonPrismStampCache() {
    stampCache.clear();
}
