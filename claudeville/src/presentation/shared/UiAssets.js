// Shared UI pixel-art asset paths and cached image loader for ClaudeVille v0.73.
// All assets live under `claudeville/assets/ui/` (outside `assets/sprites/`)
// so sprite manifest validation stays isolated from UI chrome art.

export const PROVIDER_CREST_KEYS = Object.freeze({
    claude: 'claude',
    codex: 'codex',
    openai: 'codex',
    gemini: 'gemini',
    antigravity: 'antigravity',
    deepseek: 'deepseek',
    grok: 'grok',
    xai: 'grok',
    kimi: 'kimi',
    moonshot: 'kimi',
    zai: 'zai',
    glm: 'zai',
    opencode: 'opencode',
    omp: 'omp',
});

export const HARBOR_EMBLEM_CLASSES = Object.freeze([
    'skiff',
    'cutter',
    'sloop',
    'brigantine',
    'galleon',
    'dreadnought',
    'flagship',
    'pr-cutter',
    'release-sloop',
]);

const HARBOR_EMBLEM_SET = new Set(HARBOR_EMBLEM_CLASSES);

export const MILESTONE_SEAL_KEYS = Object.freeze([
    'keel-laid',
    'maiden-voyage',
    'release-crown',
    'mended',
    'long-night',
]);

const MILESTONE_SEAL_SET = new Set(MILESTONE_SEAL_KEYS);

export const UI_FRAME_PATHS = Object.freeze({
    woodcutCorner: 'assets/ui/frames/woodcut-corner.png',
    parchmentCorner: 'assets/ui/frames/parchment-corner.png',
    brassCorner: 'assets/ui/frames/brass-corner.png',
    waxSeal: 'assets/ui/frames/wax-seal.png',
});

export const EVENSONG_EMBLEM_PATH = 'assets/ui/evensong-emblem.png';
export const EMPTY_VILLAGE_VIGNETTE_PATH = 'assets/ui/empty-village.png';

/** Return the relative `assets/ui/providers/<key>.png` path for a provider, or null. */
// The one pixel × on the 8-unit grid (the same path as #panelClose and the
// inline copies in index.html), drawn at 2x by `.cv-close-btn > svg`.
const CLOSE_GLYPH_PATH = 'M1 1h1v1H1zM2 2h1v1H2zM3 3h2v2H3zM5 2h1v1H5zM6 1h1v1H6zM2 5h1v1H2zM1 6h1v1H1zM5 5h1v1H5zM6 6h1v1H6z';

/** Dress a JS-built close button as the shared `.cv-close-btn` with the pixel ×. Without SVG support the button keeps its text. */
export function decorateCloseButton(button) {
    if (!button) return button;
    button.classList?.add?.('cv-close-btn');
    const doc = globalThis.document;
    if (typeof doc?.createElementNS !== 'function' || typeof button.replaceChildren !== 'function') return button;
    const ns = 'http://www.w3.org/2000/svg';
    const svg = doc.createElementNS(ns, 'svg');
    svg.setAttribute('viewBox', '0 0 8 8');
    svg.setAttribute('aria-hidden', 'true');
    svg.setAttribute('focusable', 'false');
    svg.setAttribute('shape-rendering', 'crispEdges');
    const path = doc.createElementNS(ns, 'path');
    path.setAttribute('fill', 'currentColor');
    path.setAttribute('d', CLOSE_GLYPH_PATH);
    svg.appendChild(path);
    button.replaceChildren(svg);
    return button;
}

export function providerCrestPath(provider) {
    const raw = String(provider || '').trim().toLowerCase().replace(/[^a-z0-9]/g, '');
    const key = PROVIDER_CREST_KEYS[raw] || null;
    return key ? `assets/ui/providers/${key}.png` : null;
}

/** Return the relative `assets/ui/harbor-emblems/<class>.png` path for a ship class. */
export function harborEmblemPath(shipClass) {
    const key = String(shipClass || '').trim().toLowerCase();
    const resolved = HARBOR_EMBLEM_SET.has(key) ? key : 'skiff';
    return `assets/ui/harbor-emblems/${resolved}.png`;
}

/** Return the relative `assets/ui/milestones/<key>.png` path for a milestone seal, or null. */
export function milestoneSealPath(key) {
    const normalized = String(key || '').trim().toLowerCase();
    return MILESTONE_SEAL_SET.has(normalized) ? `assets/ui/milestones/${normalized}.png` : null;
}

/**
 * Create a crisp decorative pixel-art `<img>` for a provider guild crest, or
 * return `null` when the provider is unmapped or `documentRef` is absent.
 */
export function createProviderCrestNode(provider, {
    className = 'cv-provider-crest',
    size = 16,
    documentRef = globalThis.document,
} = {}) {
    const src = providerCrestPath(provider);
    if (!src || !documentRef || typeof documentRef.createElement !== 'function') return null;
    const img = documentRef.createElement('img');
    img.className = className;
    img.setAttribute?.('src', src);
    img.setAttribute?.('width', String(size));
    img.setAttribute?.('height', String(size));
    img.setAttribute?.('alt', '');
    img.setAttribute?.('aria-hidden', 'true');
    img.setAttribute?.('decoding', 'async');
    img.onerror = () => img.remove?.();
    return img;
}

const UI_IMAGE_CACHE = new Map();

/**
 * Synchronously return a loaded HTMLImageElement for `src` if already cached
 * and decoded, or kick off loading in browser contexts and return null.
 */
export function getCachedUiImage(src) {
    if (!src || typeof Image !== 'function') return null;
    const cached = UI_IMAGE_CACHE.get(src);
    if (cached) {
        if (cached.failed) return null;
        return cached.loaded || (cached.image.complete && cached.image.naturalWidth > 0)
            ? cached.image
            : null;
    }
    const image = new Image();
    const record = { image, loaded: false, failed: false, promise: null };
    record.promise = new Promise((resolve) => {
        image.onload = () => {
            record.loaded = true;
            resolve(image);
        };
        image.onerror = () => {
            record.failed = true;
            resolve(null);
        };
    });
    image.src = src;
    UI_IMAGE_CACHE.set(src, record);
    return null;
}

/** Asynchronously load and cache a UI pixel-art PNG; returns null on failure or in Node. */
export async function loadUiImage(src) {
    if (!src || typeof Image !== 'function') return null;
    const ready = getCachedUiImage(src);
    if (ready) return ready;
    const record = UI_IMAGE_CACHE.get(src);
    if (!record || record.failed) return null;
    return record.promise;
}
