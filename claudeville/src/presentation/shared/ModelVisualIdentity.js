import {
    MODEL_DEFAULTS,
    contextWindowForModel,
    findModelRow,
    inferModelProvider,
} from '../../config/models.generated.js';

const EFFORT_LABELS = Object.freeze({
    off: 'off',
    none: 'none',
    minimal: 'min',
    low: 'low',
    medium: 'med',
    high: 'high',
    xhigh: 'xhigh',
    max: 'max',
    ultra: 'ultra',
});

// Head overlays (anchored above hat). Only the apex tiers — low/med/high
// moved to floor rings to avoid stacking conflicts with tall headgear.
const EFFORT_ACCESSORIES = Object.freeze({
    xhigh: 'effortXhigh',
    max: 'effortMax',
    ultra: 'effortUltra',
});

// Floor rings (anchored at feet). Used for low/medium/high reasoning tiers.
// Overlay IDs map to overlay.status.effortLow / effortMedium / effortHigh.
const EFFORT_FLOOR_RINGS = Object.freeze({
    low: 'overlay.status.effortLow',
    medium: 'overlay.status.effortMedium',
    high: 'overlay.status.effortHigh',
});

export const CODEX_EQUIPMENT_BY_CLASS = Object.freeze({
    codex: 'runeblade',
    spark: 'runeblade',
    gpt54: 'runeblade',
    gpt55: 'runeblade',
    gpt56sol: 'dawnblade',
    gpt56terra: 'earthbreaker',
    gpt56luna: 'crescentSaber',
    gpt6astra: 'worldsplitter',
});

// DeepSeek Flash's body upgrades with effort — base scout at off/none/low/med,
// shortbow archer at 'high', longbow ranger at 'xhigh'/'max' — each rung paired
// with its `.b` sibling body and resolved deterministically per `agentId`.
const DEEPSEEK_FLASH_SPRITES_BY_EFFORT = Object.freeze({
    base: Object.freeze(['agent.deepseek.flash', 'agent.deepseek.flash.b', 'agent.deepseek.flash.c']),
    high: Object.freeze(['agent.deepseek.flash.high', 'agent.deepseek.flash.high.b']),
    xhigh: Object.freeze(['agent.deepseek.flash.xhigh', 'agent.deepseek.flash.xhigh.b']),
});

const DEFAULT_EFFORT_RENDERING = Object.freeze({
    effortBakedIntoSprite: false,
    showDashboardEffortCrest: true,
    allowRuntimeEffortAccessory: true,
    allowRuntimeEffortFloorRing: true,
    allowRuntimeEffortWeapon: true,
});

const PROVIDER_BASE_SPRITES = Object.freeze(Object.fromEntries(
    Object.entries(MODEL_DEFAULTS).map(([provider, identity]) => [provider, identity.spriteId]),
));

export function defaultSpriteIdForProvider(provider) {
    const key = String(provider || '').toLowerCase();
    return PROVIDER_BASE_SPRITES[key] || MODEL_DEFAULTS.claude.spriteId;
}

// Rendering policy selects DeepSeek Flash effort variants and Neon Chiefs of
// Staff. Registry completeness accepts these alongside the provider defaults.
const GLOBAL_CHIEF_OF_STAFF_NEON_SPRITE = 'agent.gemini.neon.sovereign';
const PROJECT_CHIEF_SPRITES = Object.freeze({
    'pharos-watch': 'agent.gemini.neon.pharos',
    'claude-ville': 'agent.gemini.neon.claudeville',
    hobotnica: 'agent.gemini.neon.hobotnica',
});

export const POLICY_SPRITE_IDS = Object.freeze([
    ...Object.values(DEEPSEEK_FLASH_SPRITES_BY_EFFORT).flat(),
    GLOBAL_CHIEF_OF_STAFF_NEON_SPRITE,
    ...Object.values(PROJECT_CHIEF_SPRITES),
]);

function codexEquipment(effortTier, modelClass, { suppressBakedWeapon = false } = {}) {
    const equipment = CODEX_EQUIPMENT_BY_CLASS[modelClass] || null;
    return {
        effortAccessory: EFFORT_ACCESSORIES[effortTier] || null,
        effortFloorRing: EFFORT_FLOOR_RINGS[effortTier] || null,
        equipment,
        effortWeapon: equipment,
        suppressBakedWeapon,
    };
}

function normalizeCodexEffortTier(effortTier) {
    return effortTier === 'max' ? 'xhigh' : effortTier;
}

// Canonical provider key for palette/hue lookups, shared by the world sprite
// (AgentSprite delegates here) and the dashboard avatar (which keys its
// shared-Compositor requests with it, plan 1.7).
export function providerPaletteKey(agent) {
    const provider = String(agent?.provider || '').toLowerCase();
    const model = String(agent?.model || '').toLowerCase();
    if (model.includes('deepseek') || provider.includes('deepseek')) return 'deepseek';
    if (model.includes('glm') || provider.includes('zai') || provider.includes('zhipu') || provider.includes('glm')) return 'zai';
    if (provider.includes('opencode')) return 'opencode';
    if (provider.includes('gemini') || model.includes('gemini')) return 'gemini';
    if (provider.includes('codex') || model.includes('codex') || model.includes('gpt')) return 'codex';
    if (provider.includes('claude') || model.includes('claude')) return 'claude';
    if (provider.includes('kimi') || model.includes('kimi')) return 'kimi';
    if (provider.includes('grok') || model.includes('grok')) return 'grok';
    if (provider.includes('antigravity') || provider === 'agy') return 'gemini';
    return 'default';
}

function selectModelRow(model, provider = '') {
    const direct = findModelRow(model, provider);
    if (!direct.isDefault) return direct;

    const modelMatch = findModelRow(model);
    if (!modelMatch.isDefault) return modelMatch;

    const inferredProvider = inferModelProvider(model, provider);
    if (inferredProvider && inferredProvider !== String(provider || '').toLowerCase()) {
        const inferred = findModelRow(model, inferredProvider);
        if (inferred.row) return inferred;
    }
    return direct;
}

export function providerBaseSpriteId(model, provider = '') {
    const { row } = selectModelRow(model, provider);
    if (row?.spriteId) return row.spriteId;
    const paletteKey = providerPaletteKey({ model, provider });
    return PROVIDER_BASE_SPRITES[paletteKey] || null;
}

export function normalizeReasoningEffort(effort) {
    const normalized = String(effort || '').toLowerCase();
    if (!normalized || normalized === 'none') return normalized ? 'none' : null;
    if (normalized.includes('ultra')) return 'ultra';
    if (normalized === 'max' || normalized.includes('maximum')) return 'max';
    if (normalized.includes('xhigh') || normalized.includes('extra')) return 'xhigh';
    if (normalized.includes('high')) return 'high';
    if (normalized.includes('mid')) return 'medium';
    if (normalized.includes('medium')) return 'medium';
    if (normalized === 'min' || normalized.includes('minimal')) return 'minimal';
    if (normalized.includes('low')) return 'low';
    return normalized;
}

export function contextWindowLimitForModel(model, provider = '') {
    return contextWindowForModel(model, provider) ?? 200000;
}

// Body variants (models.json `spriteVariants`, base sheet first): one model,
// several authored bodies of the same family. An agent keeps one body for its
// whole life (a hash of its id); without an id the base body is used.
export function agentBodySpriteId(spriteId, spriteVariants, agentId) {
    if (!Array.isArray(spriteVariants) || spriteVariants.length < 2) return spriteId;
    if (agentId === null || agentId === undefined || agentId === '') return spriteId;
    return spriteVariants[signatureHash(`${agentId}:body`) % spriteVariants.length];
}

// A session's Chief of Staff scope: 'project', 'global' or null.
export function normalizeChiefOfStaffScope(value) {
    const scope = String(value ?? '').trim().toLowerCase();
    return scope === 'project' || scope === 'global' ? scope : null;
}

// Prefer the main checkout. Hobotnica can also supply only a linked worktree.
export function chiefOfStaffRepoKey(input) {
    const paths = typeof input === 'string' ? [input]
        : [input?.repoRoot, input?.projectPath ?? input?.project ?? input?.cwd, input?.projectName];
    for (const value of paths) {
        if (typeof value !== 'string') continue;
        const path = value.trim().replaceAll('\\', '/').toLowerCase()
            .replace(/\/+$/, '').replace(/\/(?:\.worktrees|\.git)(?:\/.*)?$/, '');
        const name = path.slice(path.lastIndexOf('/') + 1).replace(/\.git$/, '');
        if (Object.hasOwn(PROJECT_CHIEF_SPRITES, name)) return name;
        const parent = /(?:^|\/)worktrees\/([^/]+)\/[^/]+$/.exec(path)?.[1];
        if (parent && Object.hasOwn(PROJECT_CHIEF_SPRITES, parent)) return parent;
    }
    return null;
}

// Rank outweighs the id hash. Unlisted projects keep the Prism-Arc body.
const CHIEF_OF_STAFF_NEON_SPRITE = 'agent.gemini.neon';

export function getModelVisualIdentity(model, effort, provider = '', agentId = null, options = null) {
    const { row, isDefault } = selectModelRow(model, provider);
    const chiefOfStaffScope = normalizeChiefOfStaffScope(options?.chiefOfStaffScope);
    const chiefOfStaffRepo = chiefOfStaffScope === 'project' ? chiefOfStaffRepoKey(options) : null;
    const effortTier = normalizeReasoningEffort(effort);
    const effortAccessory = EFFORT_ACCESSORIES[effortTier] || null;
    const effortFloorRing = EFFORT_FLOOR_RINGS[effortTier] || null;

    if (!row) {
        const paletteKey = providerPaletteKey({ model, provider });
        const hasNativeEffortRegalia = paletteKey === 'claude'
            || paletteKey === 'codex'
            || paletteKey === 'deepseek'
            || paletteKey === 'gemini'
            || paletteKey === 'grok'
            || paletteKey === 'zai'
            || paletteKey === 'kimi';
        return {
            family: null,
            modelClass: 'standard',
            modelTier: null,
            label: String(model || ''),
            shortLabel: String(model || ''),
            effortTier,
            ...DEFAULT_EFFORT_RENDERING,
            ...(hasNativeEffortRegalia ? { allowRuntimeEffortAccessory: false } : null),
            effortAccessory,
            effortFloorRing,
            spriteId: PROVIDER_BASE_SPRITES[paletteKey] || null,
            paletteKey: paletteKey === 'default' ? null : paletteKey,
            trim: null,
            accent: null,
            minimapColor: null,
            chiefOfStaffScope,
            chiefOfStaffRepo,
        };
    }

    const baseIdentity = {
        family: isDefault ? row.paletteKey : row.provider,
        modelClass: row.modelClass,
        modelTier: row.modelTier,
        label: row.label,
        shortLabel: row.shortLabel,
        spriteId: row.spriteId,
        paletteKey: row.paletteKey,
        trim: row.trim,
        accent: row.accent,
        minimapColor: row.color,
        chiefOfStaffScope,
        chiefOfStaffRepo,
    };

    if (row.paletteKey !== 'codex') {
        // DeepSeek Flash is the one non-Codex row whose body upgrades with
        // effort (off/low/high/max). Only the sheet lookup folds 'max' into
        // 'xhigh'; each rung pairs base + `.b` via agentBodySpriteId so swarms
        // keep visual variety at every reasoning tier.
        const ladderPair = row.spriteId === 'agent.deepseek.flash'
            ? (DEEPSEEK_FLASH_SPRITES_BY_EFFORT[normalizeCodexEffortTier(effortTier)] || DEEPSEEK_FLASH_SPRITES_BY_EFFORT.base)
            : null;
        const isNeon = row.modelClass === 'neon';
        const resolvedSpriteId = isNeon && chiefOfStaffScope
            ? (chiefOfStaffScope === 'global' ? GLOBAL_CHIEF_OF_STAFF_NEON_SPRITE
                : PROJECT_CHIEF_SPRITES[chiefOfStaffRepo] || CHIEF_OF_STAFF_NEON_SPRITE)
            : ladderPair
                ? agentBodySpriteId(ladderPair[0], ladderPair, agentId)
                : agentBodySpriteId(row.spriteId, row.spriteVariants, agentId);
        // Neon expresses effort natively through its prism-arc/lumen-core
        // emissive charge and floating crystal prism pip; Claude wizard models
        // (Mythos, Fable, Opus, Sonnet — excluding Haiku) express apex effort
        // through ClaudeEffortHalo; DeepSeek, Gemini (non-Neon), and Grok
        // (plus Z.ai and Kimi) express apex effort through ProviderEffortRegalia
        // behind the head rather than stamping the generic yellow head effort crown.
        const isClaudeWizard = row.paletteKey === 'claude' && row.modelClass !== 'haiku';
        const hasProviderRegalia = row.paletteKey === 'deepseek'
            || row.paletteKey === 'gemini'
            || row.paletteKey === 'grok'
            || row.paletteKey === 'zai'
            || row.paletteKey === 'kimi';
        return {
            ...baseIdentity,
            effortTier,
            ...DEFAULT_EFFORT_RENDERING,
            ...(isNeon || isClaudeWizard || hasProviderRegalia ? { allowRuntimeEffortAccessory: false } : null),
            effortAccessory,
            effortFloorRing,
            spriteId: resolvedSpriteId,
        };
    }

    const equipment = codexEquipment(
        effortTier,
        row.modelClass,
        { suppressBakedWeapon: false },
    );
    const identity = {
        ...baseIdentity,
        effortTier,
        ...DEFAULT_EFFORT_RENDERING,
        // Codex models express apex effort through the burnished celestial
        // paladin solar-gear aureole (ProviderEffortRegalia) behind the helm.
        allowRuntimeEffortAccessory: false,
        ...equipment,
        spriteId: agentBodySpriteId(row.spriteId, row.spriteVariants, agentId),
    };
    if (row.modelClass === 'gpt6astra') identity.codexHeavyGearBaked = true;
    return identity;
}

export function formatModelLabel(model, effort, provider = '') {
    const identity = getModelVisualIdentity(model, effort, provider);
    let label = identity.shortLabel || String(model || '?');
    const effortTier = identity.effortTier;
    if (effortTier && effortTier !== 'none' && effortTier !== 'off') {
        label += ` ${EFFORT_LABELS[effortTier] || effortTier}`;
    }
    return label
        .replace('claude-', '')
        .replace(/-\d{8}(?=\s|$)/, '');
}

// --- Stable agent signatures (plan 2.4) -------------------------------------
//
// A bounded personal mark, subordinate to the model silhouette and the team
// trim, so an operator can follow one individual from the hero body through
// the 28 px compact GPU body, the Canvas impostor diamond, and selection.
// The index is a pure function of the agent id plus its canonical family; it
// never carries mood, rank, or any other claim about the agent. Names remain
// authoritative — 32 marks do not uniquely identify a hundred agents.

// Eight two-tone clasps: accent motif ('1') on an ink plate ('0' cells stay
// ink). Every motif differs in shape, so the mark survives monochrome.
const SIGNATURE_CLASPS = Object.freeze([
    Object.freeze(['1111', '0000', '0000', '1111']),
    Object.freeze(['1001', '1001', '1001', '1001']),
    Object.freeze(['1000', '0100', '0010', '0001']),
    Object.freeze(['0001', '0010', '0100', '1000']),
    Object.freeze(['1010', '0101', '1010', '0101']),
    Object.freeze(['1111', '1001', '1001', '1111']),
    Object.freeze(['0110', '0110', '1111', '0000']),
    Object.freeze(['1100', '1100', '0011', '0011']),
]);
// Four silhouette trims: which corners of the 6x6 plate are cut away. The
// outline reads at one device pixel per cell, where an interior motif alone
// would not.
const SIGNATURE_TRIMS = Object.freeze([
    Object.freeze([]),
    Object.freeze(['0,0', '5,5']),
    Object.freeze(['0,0', '5,0', '0,5', '5,5']),
    Object.freeze(['0,5', '5,5']),
]);

export const SIGNATURE_TRIM_COUNT = SIGNATURE_TRIMS.length;
export const SIGNATURE_CLASP_COUNT = SIGNATURE_CLASPS.length;
export const SIGNATURE_COUNT = SIGNATURE_TRIM_COUNT * SIGNATURE_CLASP_COUNT;
export const SIGNATURE_CELLS = 6;

const SIGNATURE_CACHE = new Map();
const SIGNATURE_CACHE_LIMIT = 512;

function signatureHash(text) {
    let hash = 0;
    for (let i = 0; i < text.length; i++) {
        hash = ((hash << 5) - hash) + text.charCodeAt(i);
        hash |= 0;
    }
    return Math.abs(hash);
}

function signatureRows(trim, clasp) {
    const cuts = SIGNATURE_TRIMS[trim];
    const motif = SIGNATURE_CLASPS[clasp];
    const rows = [];
    for (let y = 0; y < SIGNATURE_CELLS; y++) {
        let row = '';
        for (let x = 0; x < SIGNATURE_CELLS; x++) {
            if (cuts.includes(`${x},${y}`)) row += '0';
            else if (x === 0 || y === 0 || x === SIGNATURE_CELLS - 1 || y === SIGNATURE_CELLS - 1) row += '2';
            else row += motif[y - 1][x - 1] === '1' ? '1' : '2';
        }
        rows.push(row);
    }
    return Object.freeze(rows);
}

/**
 * Bounded personal signature for one agent inside one canonical family.
 * Pure: the same (agentId, family) always yields the same frozen record, and
 * `index` is always within [0, SIGNATURE_COUNT). `key` is namespaced by family,
 * so the same index under a different silhouette is a different signature.
 */
export function agentSignature(agentId, family) {
    const id = String(agentId ?? '');
    const familyKey = String(family ?? '');
    const cacheKey = `${familyKey}\u0000${id}`;
    const cached = SIGNATURE_CACHE.get(cacheKey);
    if (cached) return cached;
    const index = signatureHash(`${id}:${familyKey}:signature`) % SIGNATURE_COUNT;
    const trim = Math.floor(index / SIGNATURE_CLASP_COUNT);
    const clasp = index % SIGNATURE_CLASP_COUNT;
    const signature = Object.freeze({
        index,
        trim,
        clasp,
        family: familyKey,
        key: `${familyKey}#${index}`,
        rows: signatureRows(trim, clasp),
    });
    if (SIGNATURE_CACHE.size >= SIGNATURE_CACHE_LIMIT) {
        SIGNATURE_CACHE.delete(SIGNATURE_CACHE.keys().next().value);
    }
    SIGNATURE_CACHE.set(cacheKey, signature);
    return signature;
}

const SIGNATURE_STAMPS = new Map();
const SIGNATURE_STAMP_LIMIT = 240;
const SIGNATURE_STAMP_PIXEL_LIMIT = 4 * 1024 * 1024;
let signatureStampPixels = 0;

export function clearAgentSignatureCache() {
    for (const stamp of SIGNATURE_STAMPS.values()) {
        stamp.canvas.width = 0;
        stamp.canvas.height = 0;
    }
    SIGNATURE_STAMPS.clear();
    signatureStampPixels = 0;
}

/**
 * Stamps the signature centered on (x, y) at `pixel` device pixels per cell.
 * The same call renders the mark on a hero body, a compact GPU body, an
 * impostor diamond, and a dispatched child miniature.
 */
export function drawAgentSignature(ctx, signature, { x, y, pixel = 1, ink = '#150f0c', accent = '#f2d36b' } = {}) {
    const rows = signature?.rows;
    if (!ctx || !rows) return;
    const step = Math.max(1, Math.round(pixel));
    const left = Math.round(x) - Math.round(SIGNATURE_CELLS * step / 2);
    const top = Math.round(y) - Math.round(SIGNATURE_CELLS * step / 2);
    const transform = ctx.getTransform?.();
    const scaleX = transform ? Math.round(transform.a * 1e6) / 1e6 : 0;
    const scaleY = transform ? Math.round(transform.d * 1e6) / 1e6 : 0;
    // Effects and non-axis-aligned transforms must retain per-cell compositing.
    if (!transform || transform.b !== 0 || transform.c !== 0 || scaleX !== scaleY ||
        !Number.isFinite(scaleX) || scaleX <= 0 || ctx.globalCompositeOperation !== 'source-over' ||
        ctx.shadowBlur || ctx.shadowOffsetX || ctx.shadowOffsetY || (ctx.filter && ctx.filter !== 'none') ||
        (ctx.shadowColor !== 'rgba(0, 0, 0, 0)' && ctx.shadowColor !== 'transparent') ||
        typeof ink !== 'string' || typeof accent !== 'string') {
        paintAgentSignature(ctx, rows, left, top, step, ink, accent);
        return;
    }
    const width = Math.ceil(SIGNATURE_CELLS * step * scaleX);
    const height = Math.ceil(rows.length * step * scaleY);
    if (!Number.isFinite(width * height) || width * height > SIGNATURE_STAMP_PIXEL_LIMIT) {
        paintAgentSignature(ctx, rows, left, top, step, ink, accent);
        return;
    }
    const key = JSON.stringify([signature.key, rows, ink, accent, step, ctx.globalAlpha, scaleX, scaleY]);
    let stamp = SIGNATURE_STAMPS.get(key);
    if (stamp) {
        SIGNATURE_STAMPS.delete(key);
        SIGNATURE_STAMPS.set(key, stamp);
    } else {
        const canvas = document.createElement('canvas');
        canvas.width = width;
        canvas.height = height;
        const stampCtx = canvas.getContext('2d');
        stampCtx.setTransform(scaleX, 0, 0, scaleY, 0, 0);
        stampCtx.globalAlpha = ctx.globalAlpha;
        paintAgentSignature(stampCtx, rows, 0, 0, step, ink, accent);
        stamp = { canvas, pixels: width * height, fillStyle: stampCtx.fillStyle };
        while (SIGNATURE_STAMPS.size && (SIGNATURE_STAMPS.size >= SIGNATURE_STAMP_LIMIT ||
            signatureStampPixels + stamp.pixels > SIGNATURE_STAMP_PIXEL_LIMIT)) {
            const oldestKey = SIGNATURE_STAMPS.keys().next().value;
            const oldest = SIGNATURE_STAMPS.get(oldestKey);
            signatureStampPixels -= oldest.pixels;
            oldest.canvas.width = 0;
            oldest.canvas.height = 0;
            SIGNATURE_STAMPS.delete(oldestKey);
        }
        SIGNATURE_STAMPS.set(key, stamp);
        signatureStampPixels += stamp.pixels;
    }
    ctx.fillStyle = stamp.fillStyle;
    ctx.save();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.globalAlpha = 1;
    ctx.drawImage(stamp.canvas, Math.round(left * scaleX + transform.e), Math.round(top * scaleY + transform.f));
    ctx.restore();
}

function paintAgentSignature(ctx, rows, left, top, step, ink, accent) {
    for (let y0 = 0; y0 < rows.length; y0++) {
        const row = rows[y0];
        for (let x0 = 0; x0 < row.length; x0++) {
            const cell = row[x0];
            if (cell === '0') continue;
            ctx.fillStyle = cell === '1' ? accent : ink;
            ctx.fillRect(left + x0 * step, top + y0 * step, step, step);
        }
    }
}
