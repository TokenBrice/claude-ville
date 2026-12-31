// Story & art-prompt compiler for The Illuminated Chronicle.
//
// Supports two explicit modes validated through a strict structural allowlist:
//   - 'symbolic' (Strict Zero-PII): accepts ONLY whitelisted symbolic enums,
//     bounded integer counts, a YYYY-MM-DD dateKey, and up to 4 official sprite IDs.
//     Any project/highlight/villager/note or unknown field throws SceneValidationError (400).
//   - 'personalized' (Personalized Day): additionally accepts bounded, sanitized
//     day context (top project names, distilled commit/release themes, earned
//     day milestones, lead villager names, peak period, and an optional short
//     user dayNote) while STILL stripping/rejecting source code, file paths,
//     emails, URLs, credentials, and unknown fields.

export const ILLUMINATOR_STYLES = Object.freeze({
    woodcut: 'Woodcut Broadsheet',
    manuscript: 'Illuminated Manuscript',
    storybook: '16-Bit Storybook Plate',
    triptych: '4-Panel Pixel Triptych',
});

export const ILLUMINATOR_DETAIL_MODES = Object.freeze({
    personalized: 'Personalized Day',
    symbolic: 'Strict Zero-PII',
});

export const ILLUMINATOR_SEASONS = Object.freeze([
    'spring',
    'summer',
    'autumn',
    'winter',
]);

export const ILLUMINATOR_SKIES = Object.freeze([
    'clear',
    'clouds',
    'overcast',
    'rain',
    'storm',
    'snow',
    'fog',
    'dawn',
    'dusk',
    'night',
]);

export const ILLUMINATOR_ARCS = Object.freeze([
    'quiet',
    'dawn_shift',
    'day_work',
    'dusk_push',
    'long_night',
    'release_day',
]);

export const ILLUMINATOR_PEAK_PERIODS = Object.freeze([
    'dawn',
    'morning',
    'afternoon',
    'dusk',
    'night',
]);

export const ILLUMINATOR_MILESTONES = Object.freeze([
    'keel-laid',
    'maiden-voyage',
    'release-crown',
    'mended',
    'long-night',
]);

export const ILLUMINATOR_COUNT_KEYS = Object.freeze([
    'commits',
    'pushes',
    'releases',
    'mends',
    'errors',
    'compactions',
    'councils',
    'hoursActive',
    'turns',
    'agents',
]);

export const SPRITE_ID_RE = /^agent\.[a-z0-9]+\.[a-z0-9]+(\.[a-z0-9]+){0,2}$/;
export const DATE_KEY_RE = /^\d{4}-\d{2}-\d{2}$/;

const ALLOWED_SYMBOLIC_KEYS = Object.freeze(new Set([
    'dateKey',
    'style',
    'detailMode',
    'season',
    'sky',
    'arc',
    'counts',
    'cast',
]));

const ALLOWED_PERSONALIZED_KEYS = Object.freeze(new Set([
    ...ALLOWED_SYMBOLIC_KEYS,
    'projects',
    'highlights',
    'milestones',
    'villagers',
    'peakPeriod',
    'dayNote',
]));

const ALLOWED_STYLE_SET = Object.freeze(new Set(Object.keys(ILLUMINATOR_STYLES)));
const ALLOWED_DETAIL_MODE_SET = Object.freeze(new Set(Object.keys(ILLUMINATOR_DETAIL_MODES)));
const ALLOWED_SEASON_SET = Object.freeze(new Set(ILLUMINATOR_SEASONS));
const ALLOWED_SKY_SET = Object.freeze(new Set(ILLUMINATOR_SKIES));
const ALLOWED_ARC_SET = Object.freeze(new Set(ILLUMINATOR_ARCS));
const ALLOWED_PEAK_SET = Object.freeze(new Set(ILLUMINATOR_PEAK_PERIODS));
const ALLOWED_MILESTONE_SET = Object.freeze(new Set(ILLUMINATOR_MILESTONES));
const ALLOWED_COUNT_SET = Object.freeze(new Set(ILLUMINATOR_COUNT_KEYS));

const MAX_COUNT_VALUE = 9999;
const MAX_CAST_SIZE = 4;
const MAX_RAW_CAST_ENTRIES = 16;
const MAX_PROJECTS = 3;
const MAX_PROJECT_LEN = 36;
const MAX_HIGHLIGHTS = 4;
const MAX_HIGHLIGHT_LEN = 72;
const MAX_VILLAGERS = 4;
const MAX_VILLAGER_LEN = 24;
const MAX_DAY_NOTE_LEN = 120;

const PROJECT_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._ -]{0,35}$/;
const VILLAGER_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9 _.'-]{0,23}$/;
const EPHEMERAL_WORKTREE_RE = /^(child-[0-9a-f]{6,}|worktree-[0-9a-f-]{6,}|hbt-[0-9a-f-]{6,}|tmp[-_]?[0-9a-f]*)$/i;
const SECRET_LIKE_RE = /(AIza[0-9A-Za-z_-]{16,}|sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{16,}|Bearer\s+\S+|https?:\/\/\S+|[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}|(?:^|\s)(?:\/|~\/|[A-Za-z]:\\)\S+)/gi;

export class SceneValidationError extends Error {
    constructor(message) {
        super(message);
        this.name = 'SceneValidationError';
        this.statusCode = 400;
        this.code = 'INVALID_SCENE_INPUT';
    }
}

function isPlainObject(value) {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
}

function isValidCalendarDateKey(dateKey) {
    if (typeof dateKey !== 'string' || !DATE_KEY_RE.test(dateKey)) return false;
    const [year, month, day] = dateKey.split('-').map(Number);
    if (month < 1 || month > 12 || day < 1 || day > 31) return false;
    const d = new Date(Date.UTC(year, month - 1, day));
    return d.getUTCFullYear() === year
        && d.getUTCMonth() === month - 1
        && d.getUTCDate() === day;
}

function stripControlChars(text) {
    let out = '';
    for (let i = 0; i < text.length; i++) {
        const code = text.charCodeAt(i);
        out += (code < 0x20 || code === 0x7f) ? ' ' : text[i];
    }
    return out;
}

function sanitizeShortText(value, maxLen) {
    if (typeof value !== 'string') return '';
    let cleaned = stripControlChars(value)
        .replace(SECRET_LIKE_RE, ' ')
        .replace(/[`{}<>|[\]\\]/g, ' ')
        .replace(/\b[0-9a-f]{7,40}\b/gi, '')
        .replace(/\s+/g, ' ')
        .trim();
    if (cleaned.length > maxLen) {
        cleaned = cleaned.slice(0, maxLen).replace(/\s+\S*$/, '').trim() || cleaned.slice(0, maxLen).trim();
    }
    return cleaned;
}

function sanitizeProjectName(value) {
    if (typeof value !== 'string') return '';
    let candidate = value.trim();
    if (!candidate) return '';
    // Keep only the final path segment if a caller accidentally handed a path.
    if (candidate.includes('/') || candidate.includes('\\')) {
        const segments = candidate.split(/[\\/]+/).filter(Boolean);
        candidate = segments[segments.length - 1] || '';
    }
    candidate = candidate.replace(/[^A-Za-z0-9._ -]/g, '').replace(/\s+/g, ' ').trim();
    if (!candidate || candidate.length > MAX_PROJECT_LEN) return '';
    if (EPHEMERAL_WORKTREE_RE.test(candidate)) return '';
    if (!PROJECT_NAME_RE.test(candidate)) return '';
    return candidate;
}

function sanitizeHighlight(value) {
    if (typeof value !== 'string') return '';
    let text = stripControlChars(value).trim();
    // Strip conventional-commit prefixes like "feat(ui): " or "fix: "
    text = text.replace(/^(?:feat|fix|chore|refactor|docs|test|style|perf|build|ci|art)(?:\([^)]{1,28}\))?!?\s*:\s*/i, '');
    // Strip merge boilerplate
    if (/^merge\s+(?:branch|pull request|remote-tracking)/i.test(text)) return '';
    text = sanitizeShortText(text, MAX_HIGHLIGHT_LEN);
    text = text.replace(/^[-–—:.,;\s]+|[-–—:.,;\s]+$/g, '').trim();
    if (text.length < 4) return '';
    return text;
}

function sanitizeVillagerName(value) {
    if (typeof value !== 'string') return '';
    const cleaned = value.trim().replace(/\s+/g, ' ');
    if (!cleaned || cleaned.length > MAX_VILLAGER_LEN) return '';
    if (EPHEMERAL_WORKTREE_RE.test(cleaned)) return '';
    if (/^(sim-|agent-|session-|thread-|[0-9a-f]{6,}$)/i.test(cleaned)) return '';
    if (!VILLAGER_NAME_RE.test(cleaned)) return '';
    return cleaned;
}

/**
 * Validate and sanitize scene input.
 * - Default / 'symbolic' mode enforces the strict zero-PII structural firewall
 *   (rejects project names, highlights, villagers, notes, and unknown keys).
 * - 'personalized' mode additionally accepts bounded, path/secret-scrubbed
 *   day context (projects, highlights, milestones, villagers, peakPeriod, dayNote)
 *   while still rejecting unknown fields or malformed inputs with 400.
 */
export function validateAndSanitizeSceneInput(raw) {
    if (!isPlainObject(raw)) {
        throw new SceneValidationError('Scene input must be a plain object.');
    }

    const detailMode = raw.detailMode === undefined ? 'symbolic' : raw.detailMode;
    if (typeof detailMode !== 'string' || !ALLOWED_DETAIL_MODE_SET.has(detailMode)) {
        throw new SceneValidationError('detailMode must be either "symbolic" or "personalized".');
    }

    const allowedKeys = detailMode === 'personalized'
        ? ALLOWED_PERSONALIZED_KEYS
        : ALLOWED_SYMBOLIC_KEYS;

    for (const key of Object.keys(raw)) {
        if (!allowedKeys.has(key)) {
            throw new SceneValidationError(`Disallowed scene field: "${key}".`);
        }
    }

    if (!isValidCalendarDateKey(raw.dateKey)) {
        throw new SceneValidationError('dateKey must be a valid YYYY-MM-DD calendar date.');
    }

    if (typeof raw.style !== 'string' || !ALLOWED_STYLE_SET.has(raw.style)) {
        throw new SceneValidationError('style must be one of: woodcut, manuscript, storybook, triptych.');
    }

    if (typeof raw.season !== 'string' || !ALLOWED_SEASON_SET.has(raw.season)) {
        throw new SceneValidationError('season must be one of: spring, summer, autumn, winter.');
    }

    if (typeof raw.sky !== 'string' || !ALLOWED_SKY_SET.has(raw.sky)) {
        throw new SceneValidationError('sky must be a valid symbolic sky enum.');
    }

    if (typeof raw.arc !== 'string' || !ALLOWED_ARC_SET.has(raw.arc)) {
        throw new SceneValidationError('arc must be a valid symbolic day arc enum.');
    }

    if (!isPlainObject(raw.counts)) {
        throw new SceneValidationError('counts must be a plain object of bounded integers.');
    }

    for (const key of Object.keys(raw.counts)) {
        if (!ALLOWED_COUNT_SET.has(key)) {
            throw new SceneValidationError(`Disallowed counts field: "${key}".`);
        }
    }

    const cleanCounts = {};
    for (const key of ILLUMINATOR_COUNT_KEYS) {
        const value = raw.counts[key];
        if (value === undefined) {
            cleanCounts[key] = 0;
            continue;
        }
        if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > MAX_COUNT_VALUE) {
            throw new SceneValidationError(`counts.${key} must be an integer between 0 and ${MAX_COUNT_VALUE}.`);
        }
        cleanCounts[key] = value;
    }

    const rawCast = raw.cast === undefined ? [] : raw.cast;
    if (!Array.isArray(rawCast)) {
        throw new SceneValidationError('cast must be an array of official sprite IDs.');
    }
    if (rawCast.length > MAX_RAW_CAST_ENTRIES) {
        throw new SceneValidationError(`cast must contain at most ${MAX_CAST_SIZE} sprite IDs.`);
    }

    const cleanCast = [];
    const seenCast = new Set();
    const castIndices = [];
    for (const [index, entry] of rawCast.entries()) {
        if (typeof entry !== 'string' || !SPRITE_ID_RE.test(entry)) {
            throw new SceneValidationError('Each cast entry must be a valid official sprite ID.');
        }
        if (seenCast.has(entry)) continue;
        seenCast.add(entry);
        castIndices.push(index);
        cleanCast.push(entry);
        if (cleanCast.length > MAX_CAST_SIZE) {
            throw new SceneValidationError(`cast may contain at most ${MAX_CAST_SIZE} unique sprite IDs.`);
        }
    }

    if (detailMode === 'symbolic') {
        return Object.freeze({
            dateKey: raw.dateKey,
            style: raw.style,
            detailMode: 'symbolic',
            season: raw.season,
            sky: raw.sky,
            arc: raw.arc,
            counts: Object.freeze(cleanCounts),
            cast: Object.freeze(cleanCast),
        });
    }

    // Personalized mode fields (strictly bounded and scrubbed).
    const cleanProjects = [];
    if (raw.projects !== undefined) {
        if (!Array.isArray(raw.projects) || raw.projects.length > MAX_PROJECTS * 2) {
            throw new SceneValidationError(`projects must be an array of at most ${MAX_PROJECTS} project names.`);
        }
        const seenProj = new Set();
        for (const p of raw.projects) {
            if (typeof p !== 'string') throw new SceneValidationError('Each project name must be a string.');
            if (p.includes('/') || p.includes('\\')) {
                throw new SceneValidationError('Project names must not contain file paths.');
            }
            const clean = sanitizeProjectName(p);
            if (!clean) continue;
            const key = clean.toLowerCase();
            if (seenProj.has(key)) continue;
            seenProj.add(key);
            cleanProjects.push(clean);
            if (cleanProjects.length >= MAX_PROJECTS) break;
        }
    }

    const cleanHighlights = [];
    if (raw.highlights !== undefined) {
        if (!Array.isArray(raw.highlights) || raw.highlights.length > MAX_HIGHLIGHTS * 2) {
            throw new SceneValidationError(`highlights must be an array of at most ${MAX_HIGHLIGHTS} short themes.`);
        }
        const seenHl = new Set();
        for (const h of raw.highlights) {
            if (typeof h !== 'string') throw new SceneValidationError('Each highlight must be a string.');
            const clean = sanitizeHighlight(h);
            if (!clean) continue;
            const key = clean.toLowerCase();
            if (seenHl.has(key)) continue;
            seenHl.add(key);
            cleanHighlights.push(clean);
            if (cleanHighlights.length >= MAX_HIGHLIGHTS) break;
        }
    }

    const cleanMilestones = [];
    if (raw.milestones !== undefined) {
        if (!Array.isArray(raw.milestones)) {
            throw new SceneValidationError('milestones must be an array of valid milestone keys.');
        }
        const seenMs = new Set();
        for (const m of raw.milestones) {
            if (typeof m !== 'string' || !ALLOWED_MILESTONE_SET.has(m)) {
                throw new SceneValidationError(`Invalid milestone key: "${m}".`);
            }
            if (seenMs.has(m)) continue;
            seenMs.add(m);
            cleanMilestones.push(m);
        }
    }

    const cleanVillagers = [];
    if (raw.villagers !== undefined) {
        if (!Array.isArray(raw.villagers) || raw.villagers.length > MAX_VILLAGERS * 2) {
            throw new SceneValidationError(`villagers must be an array of at most ${MAX_VILLAGERS} names.`);
        }
        if (raw.villagers.some(v => typeof v !== 'string')) {
            throw new SceneValidationError('Each villager name must be a string.');
        }
        // A missing or repeated name leaves its sprite unnamed. Compacting
        // just the names would give the next villager the wrong silhouette.
        const seenVil = new Set();
        const indices = rawCast.length ? castIndices : raw.villagers.keys();
        for (const index of indices) {
            if (index >= raw.villagers.length) break;
            const clean = sanitizeVillagerName(raw.villagers[index]);
            const key = clean.toLowerCase();
            if (clean && !seenVil.has(key)) {
                seenVil.add(key);
                cleanVillagers.push(clean);
            } else if (rawCast.length) {
                cleanVillagers.push('');
            }
            if (cleanVillagers.length >= MAX_VILLAGERS) break;
        }
    }

    let peakPeriod = null;
    if (raw.peakPeriod !== undefined && raw.peakPeriod !== null && raw.peakPeriod !== '') {
        if (typeof raw.peakPeriod !== 'string' || !ALLOWED_PEAK_SET.has(raw.peakPeriod)) {
            throw new SceneValidationError('peakPeriod must be one of: dawn, morning, afternoon, dusk, night.');
        }
        peakPeriod = raw.peakPeriod;
    }

    let dayNote = '';
    if (raw.dayNote !== undefined && raw.dayNote !== null) {
        if (typeof raw.dayNote !== 'string') {
            throw new SceneValidationError('dayNote must be a string.');
        }
        dayNote = sanitizeShortText(raw.dayNote, MAX_DAY_NOTE_LEN);
    }

    return Object.freeze({
        dateKey: raw.dateKey,
        style: raw.style,
        detailMode: 'personalized',
        season: raw.season,
        sky: raw.sky,
        arc: raw.arc,
        counts: Object.freeze(cleanCounts),
        cast: Object.freeze(cleanCast),
        projects: Object.freeze(cleanProjects),
        highlights: Object.freeze(cleanHighlights),
        milestones: Object.freeze(cleanMilestones),
        villagers: Object.freeze(cleanVillagers),
        peakPeriod,
        dayNote,
    });
}

// Symbolic village archetypes derived strictly from official sprite IDs.
const ARCHETYPE_BY_SPRITE_BASE = Object.freeze({
    'agent.claude.mythos': Object.freeze({ singular: 'Mythos Oracle', plural: 'Mythos Oracles', article: 'a' }),
    'agent.claude.fable': Object.freeze({ singular: 'Fable Weaver', plural: 'Fable Weavers', article: 'a' }),
    'agent.claude.opus': Object.freeze({ singular: 'Opus Archmage', plural: 'Opus Archmages', article: 'an' }),
    'agent.claude.sonnet': Object.freeze({ singular: 'Sonnet Chronicler', plural: 'Sonnet Chroniclers', article: 'a' }),
    'agent.claude.haiku': Object.freeze({ singular: 'Haiku Scout', plural: 'Haiku Scouts', article: 'a' }),
    'agent.codex.gpt6astra': Object.freeze({ singular: 'Astra Starweaver', plural: 'Astra Starweavers', article: 'an' }),
    'agent.codex.gpt56sol': Object.freeze({ singular: 'Solar Paladin', plural: 'Solar Paladins', article: 'a' }),
    'agent.codex.gpt56luna': Object.freeze({ singular: 'Lunar Artificer', plural: 'Lunar Artificers', article: 'a' }),
    'agent.codex.gpt56terra': Object.freeze({ singular: 'Terra Warden', plural: 'Terra Wardens', article: 'a' }),
    'agent.codex.default': Object.freeze({ singular: 'Guild Vanguard', plural: 'Guild Vanguards', article: 'a' }),
    'agent.gemini.neon': Object.freeze({ singular: 'Neon Alchemist', plural: 'Neon Alchemists', article: 'a' }),
    'agent.gemini.neon.sovereign': Object.freeze({ singular: 'Celestial Arbiter', plural: 'Celestial Arbiters', article: 'a' }),
    'agent.gemini.neon.pharos': Object.freeze({ singular: 'Harbor Vigilant', plural: 'Harbor Vigilants', article: 'a' }),
    'agent.gemini.neon.hobotnica': Object.freeze({ singular: 'Kraken-Cloak Weaver', plural: 'Kraken-Cloak Weavers', article: 'a' }),
    'agent.gemini.neon.claudeville': Object.freeze({ singular: 'Bardcore Chronicler', plural: 'Bardcore Chroniclers', article: 'a' }),
    'agent.gemini.argon': Object.freeze({ singular: 'Argon Astrolabist', plural: 'Argon Astrolabists', article: 'an' }),
    'agent.gemini.carbon': Object.freeze({ singular: 'Carbon Forgemaster', plural: 'Carbon Forgemasters', article: 'a' }),
    'agent.gemini.helium': Object.freeze({ singular: 'Helium Aeronaut', plural: 'Helium Aeronauts', article: 'a' }),
    'agent.gemini.hydrogen': Object.freeze({ singular: 'Hydrogen Courier', plural: 'Hydrogen Couriers', article: 'a' }),
    'agent.gemini.flash': Object.freeze({ singular: 'Swift Glassblower', plural: 'Swift Glassblowers', article: 'a' }),
    'agent.gemini.base': Object.freeze({ singular: 'Starlight Scribe', plural: 'Starlight Scribes', article: 'a' }),
    'agent.deepseek.pro': Object.freeze({ singular: 'Deepwater Mason', plural: 'Deepwater Masons', article: 'a' }),
    'agent.deepseek.flash': Object.freeze({ singular: 'Tide Runner', plural: 'Tide Runners', article: 'a' }),
    'agent.grok.base': Object.freeze({ singular: 'Compass Pathfinder', plural: 'Compass Pathfinders', article: 'a' }),
    'agent.kimi.base': Object.freeze({ singular: 'Moonlit Archivist', plural: 'Moonlit Archivists', article: 'a' }),
    'agent.zai.glm': Object.freeze({ singular: 'Ember Cartographer', plural: 'Ember Cartographers', article: 'an' }),
    'agent.zai.flash': Object.freeze({ singular: 'Lantern Runner', plural: 'Lantern Runners', article: 'a' }),
});

const DEFAULT_ARCHETYPE = Object.freeze({
    singular: 'Village Artisan',
    plural: 'Village Artisans',
    article: 'a',
});

const MILESTONE_LABEL = Object.freeze({
    'keel-laid': 'Keel Laid',
    'maiden-voyage': 'Maiden Voyage',
    'release-crown': 'Release Crown',
    mended: 'Mended',
    'long-night': 'Long Night',
});

const MILESTONE_VISUAL_EMBLEM = Object.freeze({
    'keel-laid': 'a freshly framed ship keel with golden hammer and timber ribs',
    'maiden-voyage': 'a swift sailing cutter unfurling its main canvas out past the breakwater',
    'release-crown': 'a crowned guild flagship departing beneath festive harbor pennants',
    mended: 'a rekindled forge anvil glowing gold with freshly repaired ironwork',
    'long-night': 'a ring of warm brass watch-lanterns burning late into the starlit sky',
});

const MONTH_NAMES = Object.freeze([
    'Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun',
    'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec',
]);
const WEEKDAY_NAMES = Object.freeze(['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']);

function formatCalendarDate(dateKey) {
    const [year, month, day] = dateKey.split('-').map(Number);
    const d = new Date(Date.UTC(year, month - 1, day));
    const wd = WEEKDAY_NAMES[d.getUTCDay()];
    const mon = MONTH_NAMES[month - 1];
    return {
        long: `${wd}, ${mon} ${day}, ${year}`,
        banner: `${mon.toUpperCase()} ${day}, ${year}`,
    };
}

function archetypeForSpriteId(spriteId) {
    if (ARCHETYPE_BY_SPRITE_BASE[spriteId]) return ARCHETYPE_BY_SPRITE_BASE[spriteId];
    const parts = spriteId.split('.');
    if (parts.length >= 4) {
        const base = parts.slice(0, 3).join('.');
        if (ARCHETYPE_BY_SPRITE_BASE[base]) return ARCHETYPE_BY_SPRITE_BASE[base];
    }
    const providerBase = `${parts[0]}.${parts[1]}.base`;
    return ARCHETYPE_BY_SPRITE_BASE[providerBase] || DEFAULT_ARCHETYPE;
}

const SMALL_NUMBERS = Object.freeze([
    'zero', 'one', 'two', 'three', 'four', 'five', 'six',
    'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve',
]);

function countWord(n) {
    return n >= 0 && n < SMALL_NUMBERS.length ? SMALL_NUMBERS[n] : String(n);
}

function joinList(items) {
    if (items.length === 0) return '';
    if (items.length === 1) return items[0];
    if (items.length === 2) return `${items[0]} and ${items[1]}`;
    return `${items.slice(0, -1).join(', ')}, and ${items[items.length - 1]}`;
}

const SKY_PHRASE = Object.freeze({
    clear: (season) => `Under clear ${season} skies`,
    clouds: (season) => `Beneath drifting ${season} clouds`,
    overcast: (season) => `Under an overcast ${season} sky`,
    rain: (season) => `Under ${season} rain`,
    storm: (season) => `Through a ${season} squall`,
    snow: (season) => `Beneath falling ${season} snow`,
    fog: (season) => `Through ${season} sea-mist`,
    dawn: (season) => `At pale ${season} dawn`,
    dusk: (season) => `In amber ${season} dusk`,
    night: (season) => `Beneath a starlit ${season} night`,
});

const ARC_VERB_PHRASE = Object.freeze({
    quiet: 'kept a quiet watch over the terraces',
    dawn_shift: 'labored through the dawn shift',
    day_work: 'worked steadily across the village yard',
    dusk_push: 'pressed into the dusk push along the quay',
    long_night: 'worked through the long night by lantern light',
    release_day: 'gathered for a crowned harbor launch',
});

const PEAK_PERIOD_PHRASE = Object.freeze({
    dawn: 'a brisk dawn rush',
    morning: 'a lively morning surge',
    afternoon: 'a roaring afternoon surge',
    dusk: 'an amber dusk push',
    night: 'a lantern-lit midnight watch',
});

function buildCastPhrase(cast, villagers = [], totalAgents = 0) {
    if (!cast.length) {
        if (villagers.length > 0) {
            return { phrase: joinList(villagers), archetypes: [] };
        }
        return { phrase: 'the village artisans', archetypes: [] };
    }
    const archetypes = cast.map(id => archetypeForSpriteId(id).singular);
    if (villagers.some(Boolean)) {
        const named = cast.map((spriteId, idx) => {
            const arch = archetypeForSpriteId(spriteId);
            const name = villagers[idx];
            return name ? `${name} (${arch.singular})` : `${arch.article} ${arch.singular}`;
        });
        const extra = totalAgents > named.length ? totalAgents - named.length : 0;
        if (extra >= 2) {
            return { phrase: `${joinList(named)} alongside ${extra} fellow artisans`, archetypes };
        }
        return { phrase: joinList(named), archetypes };
    }

    const grouped = [];
    const indexByKey = new Map();
    for (const spriteId of cast) {
        const arch = archetypeForSpriteId(spriteId);
        const existingIdx = indexByKey.get(arch.singular);
        if (existingIdx !== undefined) {
            grouped[existingIdx].count += 1;
        } else {
            indexByKey.set(arch.singular, grouped.length);
            grouped.push({ arch, count: 1 });
        }
    }
    const parts = grouped.map(({ arch, count }) => (
        count === 1
            ? `${arch.article} ${arch.singular}`
            : `${countWord(count)} ${arch.plural}`
    ));
    return { phrase: joinList(parts), archetypes };
}

function buildDeedClauses(counts) {
    const releaseDeed = counts.releases > 0
        ? (counts.releases === 1
            ? 'launched a Release Sloop from the Harbor'
            : `launched ${countWord(counts.releases)} Release Sloops from the Harbor`)
        : null;

    const deeds = [];
    if (counts.mends > 0) {
        deeds.push(counts.mends === 1
            ? 'mended an anvil fault'
            : `mended ${countWord(counts.mends)} anvil faults`);
    }
    if (counts.commits > 0) {
        deeds.push(counts.commits === 1
            ? 'laid a fresh keel in the shipyard'
            : `laid ${countWord(counts.commits)} keels in the shipyard`);
    }
    if (counts.pushes > 0 && !releaseDeed) {
        deeds.push(counts.pushes === 1
            ? 'sent a timber vessel out on the tide'
            : `sent ${countWord(counts.pushes)} vessels out on the tide`);
    }
    if (counts.councils > 0) {
        deeds.push(counts.councils === 1
            ? 'convened a guild council'
            : `convened ${countWord(counts.councils)} guild councils`);
    }
    if (counts.compactions > 0) {
        deeds.push(counts.compactions === 1
            ? 'bound an archive folio'
            : `bound ${countWord(counts.compactions)} archive folios`);
    }
    if (counts.errors > 0 && deeds.length < 2) {
        deeds.push(counts.errors === 1
            ? 'weathered a forge alarm'
            : `weathered ${countWord(counts.errors)} forge alarms`);
    }

    if (releaseDeed) {
        return [...deeds.slice(0, 2), releaseDeed];
    }
    return deeds.slice(0, 3);
}

const STYLE_ART_DIRECTION = Object.freeze({
    woodcut: [
        'Style: 16-bit pixel-art medieval woodcut broadsheet engraving.',
        'Palette: deep walnut-sepia ink linework, warm antique ivory parchment ground, restrained heraldic gold and vermilion relief accents.',
        'Craft: crisp binary pixel clusters, hand-carved woodblock crosshatching, bold timber and harbor silhouettes, carved foliate border framing.',
    ].join(' '),
    manuscript: [
        'Style: 16-bit pixel-art illuminated medieval manuscript miniature plate in the tradition of a Book of Hours.',
        'Palette: burnished gold leaf accents, ultramarine sky wash, vermilion wax-seal highlights, warm walnut and parchment tones.',
        'Craft: crisp pixel-art miniature diorama enclosed in an ornate gilded corner-rosette border, intricate isometric village detail.',
    ].join(' '),
    storybook: [
        'Style: lush 16-bit SNES/GBA isometric pixel-art storybook diorama plate.',
        'Palette: rich warm lantern amber, weathered slate stone, cedar timber roofs, deep harbor water reflections, atmospheric seasonal lighting.',
        'Craft: crisp pixel-perfect isometric architecture and miniature characters with expressive silhouettes and cozy handcrafted detail.',
    ].join(' '),
    triptych: [
        'Style: 4-panel sequential 16-bit pixel-art narrative plate divided into four crisp walnut-and-brass framed panels (2x2 grid).',
        'Craft: cohesive medieval pixel-art palette, consistent character silhouettes across all four panels, crisp integer pixel edges.',
    ].join(' '),
});

const SEASON_VISUAL_CUES = Object.freeze({
    spring: 'fresh emerald foliage, cherry blossoms along stone walls, bright clear harbor ripples',
    summer: 'lush sun-warmed foliage, golden sunlight on shingled roofs, vibrant azure coastal water',
    autumn: 'amber and crimson maple leaves, fallen foliage on cobblestones, misty copper horizon',
    winter: 'snow-dusted slate roofs, frost on timber piers, glowing amber hearth and lantern windows',
});

const SKY_VISUAL_CUES = Object.freeze({
    clear: 'crisp clear sky with gentle directional sunbeams',
    clouds: 'soft layered cumulus clouds drifting overhead',
    overcast: 'muted silver-slate overcast sky with warm contrasting lantern glow',
    rain: 'slanted pixel rain streaks, glistening wet cobblestones, rippling harbor water',
    storm: 'dramatic dark storm clouds, sea spray on the breakwater, bright beacon lanterns',
    snow: 'drifting pixel snowflakes and hushed wintry twilight',
    fog: 'soft coastal sea-mist curling around the harbor piers and rooftops',
    dawn: 'rose-amber sunrise glow breaking over the eastern sea',
    dusk: 'deep twilight indigo and burnished copper sunset over the harbor',
    night: 'deep starlit indigo night sky lit by warm brass street lanterns and hearth windows',
});

function buildScaleDirection(counts) {
    const busyScore = counts.commits + counts.pushes * 4 + counts.releases * 20 + Math.floor(counts.turns / 8);
    if (busyScore >= 80 || counts.agents >= 25) {
        return 'Village energy: an epic, bustling peak-day spectacle — crowded cobblestone yards, roaring forge chimneys, timber carts, and a whole flotilla of rigged cutters and sailboats filling the harbor.';
    }
    if (busyScore >= 15 || counts.agents >= 6) {
        return 'Village energy: a lively, productive craft day — active smiths at the glowing anvil, scribes unrolling charts on stone tables, and dockhands rigging timber sloops.';
    }
    return 'Village energy: an intimate, contemplative watch — quiet lantern-lit stone terraces, calm harbor waters, and focused artisans at their worktables.';
}

function buildProjectHeraldryCue(projects) {
    if (!projects?.length) return '';
    const emblemList = projects.map(name => `"${name}"`).join(' and ');
    return [
        `Realm & project heraldry: personalize the village specifically for ${emblemList}!`,
        `Invent playful medieval visual crests and cloth guild pennants inspired by the meaning/imagery of ${emblemList} (for example, turn words in the project names into painted heraldic banner emblems, carved workshop signboards, figureheads on the harbor ships, and colorful guild flags flying above the docks and keep).`,
    ].join(' ');
}

function buildHighlightsVisualCue(highlights, dayNote) {
    const lines = [];
    if (highlights?.length) {
        lines.push(`Specific day craft motifs: visually weave concrete story props and activities inspired by today's actual deeds — ${highlights.map(h => `"${h}"`).join('; ')} — onto the worktables, blueprints, forge pieces, and harbor cargo.`);
    }
    if (dayNote) {
        lines.push(`Special day focus from the chronicler: "${dayNote}". Make this theme unmistakably visible in the central composition.`);
    }
    return lines.join('\n');
}

function buildTriptychProgression(s) {
    const leadProject = s.projects?.[0] ? `for ${s.projects[0]}` : 'across the village';
    const secondProject = s.projects?.[1] ? `and ${s.projects[1]}` : '';
    const themeBeat = s.highlights?.[0]
        ? `actively crafting "${s.highlights[0]}"`
        : 'at the glowing forge anvil and archive worktables';
    const climaxBeat = (s.counts.releases > 0 || s.arc === 'release_day')
        ? `launching a gilded flagship ${leadProject} under festive harbor pennants`
        : s.counts.pushes > 0
            ? `sending ${s.counts.pushes >= 10 ? 'a proud fleet of sails' : 'fresh vessels'} out from the shipyard ${leadProject} ${secondProject}`.trim()
            : s.highlights?.[1]
                ? `completing "${s.highlights[1]}" at the quay`
                : 'gathering at the harbor quay with completed work';
    const peakCue = s.peakPeriod ? `during ${PEAK_PERIOD_PHRASE[s.peakPeriod]}` : '';
    return [
        `Panel 1 (Top-Left): Arrival under the ${s.season} sky carrying banners ${leadProject}.`,
        `Panel 2 (Top-Right): Peak craft ${peakCue} — villagers ${themeBeat}.`.replace(/\s+/g, ' '),
        `Panel 3 (Bottom-Left): The day's climax — ${climaxBeat}.`,
        `Panel 4 (Bottom-Right): Evening lantern calm along the harbor reflecting the day's earned milestones.`,
    ].join(' ');
}

/**
 * Compile a validated scene into a deterministic English village fable and
 * Nano Banana 3 pixel-art prompt. Always re-validates input.
 */
export function compileChronicleStory(input) {
    const s = validateAndSanitizeSceneInput(input);
    const isPersonalized = s.detailMode === 'personalized';
    const dateInfo = formatCalendarDate(s.dateKey);
    const skyOpener = SKY_PHRASE[s.sky](s.season);
    const { phrase: castPhrase, archetypes: castArchetypes } = buildCastPhrase(
        s.cast,
        isPersonalized ? s.villagers : [],
        isPersonalized ? s.counts.agents : 0,
    );
    const deeds = buildDeedClauses(s.counts);

    let fable;
    if (!isPersonalized) {
        if (s.arc === 'quiet' && deeds.length === 0) {
            fable = `${skyOpener}, ${castPhrase} kept a quiet watch across the harbor and stone terraces.`;
        } else if (deeds.length === 0) {
            const hoursSuffix = s.counts.hoursActive >= 2
                ? ` across ${countWord(s.counts.hoursActive)} lantern-lit hours`
                : '';
            fable = `${skyOpener}, ${castPhrase} ${ARC_VERB_PHRASE[s.arc]}${hoursSuffix}.`;
        } else {
            const actions = [ARC_VERB_PHRASE[s.arc], ...deeds];
            fable = `${skyOpener}, ${castPhrase} ${joinList(actions)}.`;
        }
    } else {
        const realmPhrase = s.projects.length > 0
            ? ` across ${joinList(s.projects)}`
            : '';
        const periodPhrase = s.peakPeriod
            ? ` through ${PEAK_PERIOD_PHRASE[s.peakPeriod]}`
            : '';
        const hoursPart = s.counts.hoursActive >= 2
            ? ` (${s.counts.hoursActive}h active)`
            : '';
        const opening = `On ${dateInfo.long}, ${skyOpener.toLowerCase()}${realmPhrase}, ${castPhrase}`;
        const deedParts = [];
        if (s.counts.commits > 0) deedParts.push(`forged ${s.counts.commits} ${s.counts.commits === 1 ? 'commit' : 'commits'}`);
        if (s.counts.pushes > 0) deedParts.push(`sailed ${s.counts.pushes} ${s.counts.pushes === 1 ? 'push' : 'pushes'}`);
        if (s.counts.releases > 0) deedParts.push(`crowned ${s.counts.releases} ${s.counts.releases === 1 ? 'release' : 'releases'}`);
        if (s.counts.mends > 0) deedParts.push(`mended ${s.counts.mends} ${s.counts.mends === 1 ? 'fault' : 'faults'}`);
        if (s.counts.turns > 0 && deedParts.length < 3) deedParts.push(`completed ${s.counts.turns} turns`);

        const mainBody = deedParts.length > 0
            ? `${ARC_VERB_PHRASE[s.arc]}${periodPhrase}${hoursPart}, ${joinList(deedParts)}`
            : `${ARC_VERB_PHRASE[s.arc]}${periodPhrase}${hoursPart}`;

        const extraSentences = [];
        if (s.highlights.length > 0) {
            extraSentences.push(`Key works: ${joinList(s.highlights.slice(0, 3))}.`);
        }
        if (s.milestones.length > 0) {
            const labels = s.milestones.map(m => MILESTONE_LABEL[m]).filter(Boolean);
            if (labels.length > 0) {
                extraSentences.push(`Seals earned: ${joinList(labels)}.`);
            }
        }
        if (s.dayNote) {
            extraSentences.push(`Chronicler note: ${s.dayNote}.`);
        }
        fable = `${opening} ${mainBody}.${extraSentences.length ? ' ' + extraSentences.join(' ') : ''}`;
    }

    const landmark = (s.counts.releases > 0 || s.arc === 'release_day')
        ? 'Center the composition on the medieval stone Harbor quay with a gilded Release Sloop unfurling its sails beside the lighthouse beacon.'
        : (s.counts.pushes >= 10)
            ? 'Center the composition on the bustling Harbor shipyard and Forge terrace overlooking an armada of departing timber vessels.'
            : (s.counts.mends > 0 || s.counts.commits > 0)
                ? 'Feature the timber-and-stone Village Forge, Archive Keep, and Harbor overlook connected by lantern-lit cobblestone terraces.'
                : 'Feature the serene medieval Archive Keep, stone terraces, and harbor lookout.';

    const castCue = s.cast.length > 0
        ? `Match the exact visual silhouettes, cloaks, hats, and color palettes of the attached reference character portraits (${castArchetypes.join(', ')}).`
        : 'Populate the scene with tiny robed medieval village artisans working peacefully around the harbor and archive.';

    const promptLines = [
        `Create a bespoke ClaudeVille Chronicle illustration plate in 16:9 widescreen composition.`,
        STYLE_ART_DIRECTION[s.style],
    ];

    if (s.style === 'triptych') {
        promptLines.push(`4-Panel Narrative Progression: ${buildTriptychProgression(s)}`);
    }

    promptLines.push(
        `Scene fable: "${fable}"`,
        `Seasonal setting: ${SEASON_VISUAL_CUES[s.season]}.`,
        `Atmosphere and sky: ${SKY_VISUAL_CUES[s.sky]}.`,
        landmark,
        castCue,
    );

    if (isPersonalized) {
        promptLines.push(buildScaleDirection(s.counts));
        const heraldry = buildProjectHeraldryCue(s.projects);
        if (heraldry) promptLines.push(heraldry);
        const highlightsCue = buildHighlightsVisualCue(s.highlights, s.dayNote);
        if (highlightsCue) promptLines.push(highlightsCue);
        if (s.milestones.length > 0) {
            const emblemCues = s.milestones.slice(0, 3).map(m => MILESTONE_VISUAL_EMBLEM[m]).filter(Boolean);
            if (emblemCues.length > 0) {
                promptLines.push(`Earned milestone emblems to feature in the scene: ${emblemCues.join('; ')}.`);
            }
        }
    }

    promptLines.push('Use the attached village building sprite as architectural style reference for roof pitch, stonework, and pixel scale.');

    if (isPersonalized && (s.style === 'manuscript' || s.style === 'woodcut')) {
        const bannerProjects = s.projects.length > 0
            ? ` · ${s.projects.slice(0, 2).join(' & ').toUpperCase()}`
            : '';
        const cartoucheText = `${dateInfo.banner}${bannerProjects}`;
        promptLines.push(
            `INSCRIPTION RULE: Include ONE crisp, clean medieval parchment ribbon banner centered in the bottom border reading EXACTLY "${cartoucheText}" in tidy gold-and-ink serif/pixel lettering. Keep the interior village scene itself 100% free of floating text, labels, speech bubbles, UI chrome, or watermarks.`,
        );
    } else {
        promptLines.push(
            'STRICT VISUAL RULE: Pure visual illustration only — ZERO text, ZERO letters, ZERO numbers, ZERO titles, ZERO speech bubbles, ZERO UI buttons, and ZERO watermarks anywhere in the image.',
        );
    }

    return Object.freeze({
        fable,
        prompt: promptLines.join('\n'),
        styleLabel: ILLUMINATOR_STYLES[s.style],
        detailMode: s.detailMode,
        castArchetypes: Object.freeze(castArchetypes),
        referenceSpriteIds: Object.freeze([...s.cast]),
        projects: Object.freeze(isPersonalized ? [...s.projects] : []),
    });
}

function seasonFromDateKey(dateKey) {
    const month = Number(String(dateKey).slice(5, 7));
    if (month >= 3 && month <= 5) return 'spring';
    if (month >= 6 && month <= 8) return 'summer';
    if (month >= 9 && month <= 11) return 'autumn';
    return 'winter';
}

function clampInt(value) {
    const n = Number(value);
    if (!Number.isFinite(n) || n <= 0) return 0;
    return Math.min(MAX_COUNT_VALUE, Math.floor(n));
}

function resolveSymbolicSky(sky, dominantHour) {
    if (typeof sky === 'string' && ALLOWED_SKY_SET.has(sky)) {
        return sky;
    }
    const entries = Array.isArray(sky)
        ? sky.filter(Boolean)
        : (sky && typeof sky === 'object' ? Object.values(sky).filter(Boolean) : []);

    let hasSnow = false;
    let maxRain = 0;
    let cloudSum = 0;
    let cloudCount = 0;
    for (const item of entries) {
        if (typeof item === 'string' && ALLOWED_SKY_SET.has(item)) return item;
        if (!item || typeof item !== 'object') continue;
        if (Number(item.snow) > 0) hasSnow = true;
        if (Number(item.rain) > maxRain) maxRain = Number(item.rain);
        if (Number.isFinite(Number(item.cloud))) {
            cloudSum += Number(item.cloud);
            cloudCount += 1;
        }
    }
    if (hasSnow) return 'snow';
    if (maxRain >= 2) return 'storm';
    if (maxRain >= 1) return 'rain';
    if (cloudCount > 0) {
        const avgCloud = cloudSum / cloudCount;
        if (avgCloud >= 2.5) return 'overcast';
        if (avgCloud >= 1) return 'clouds';
    }
    if (dominantHour !== null) {
        if (dominantHour >= 22 || dominantHour < 5) return 'night';
        if (dominantHour >= 5 && dominantHour < 8) return 'dawn';
        if (dominantHour >= 18 && dominantHour < 22) return 'dusk';
    }
    return 'clear';
}

function resolveFallbackDateKey() {
    const now = new Date();
    const y = now.getFullYear();
    const m = String(now.getMonth() + 1).padStart(2, '0');
    const d = String(now.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
}

function extractTopProjects(summary, events) {
    const counts = new Map();
    const display = new Map();
    const bump = (raw, weight = 1) => {
        const clean = sanitizeProjectName(raw);
        if (!clean) return;
        const key = clean.toLowerCase();
        if (!display.has(key)) display.set(key, clean);
        counts.set(key, (counts.get(key) || 0) + weight);
    };
    if (Array.isArray(summary?.projects)) {
        for (const entry of summary.projects) {
            const rawName = typeof entry === 'string'
                ? entry
                : (entry?.name ?? entry?.key ?? entry?.project ?? '');
            bump(rawName, 1);
        }
    }
    for (const ev of Array.isArray(events) ? events : []) {
        if (!ev || typeof ev !== 'object') continue;
        const kind = String(ev.kind || ev.type || '').trim().toLowerCase();
        const weight = (kind === 'release') ? 8 : (kind === 'push' ? 4 : (kind === 'commit' ? 3 : 1));
        if (ev.project) bump(ev.project, weight);
    }
    return [...counts.entries()]
        .sort((a, b) => (b[1] - a[1]) || a[0].localeCompare(b[0]))
        .slice(0, MAX_PROJECTS)
        .map(([key]) => display.get(key));
}

function extractDayHighlights(events) {
    const scored = [];
    const seen = new Set();
    for (const ev of Array.isArray(events) ? events : []) {
        if (!ev || typeof ev !== 'object') continue;
        const kind = String(ev.kind || ev.type || '').trim().toLowerCase();
        if (kind !== 'release' && kind !== 'commit' && kind !== 'mended') continue;
        const rawLabel = ev.label || ev.title || ev.message || '';
        const clean = sanitizeHighlight(rawLabel);
        if (!clean) continue;
        const dedupeKey = clean.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
        if (!dedupeKey || seen.has(dedupeKey)) continue;
        seen.add(dedupeKey);
        const priority = kind === 'release' ? 3 : (kind === 'commit' ? 2 : 1);
        scored.push({ clean, priority, ts: Number(ev.ts) || 0 });
    }
    // Prefer releases first, then diverse recent commits spanning the day.
    scored.sort((a, b) => (b.priority - a.priority) || (b.ts - a.ts));
    return scored.slice(0, MAX_HIGHLIGHTS).map(entry => entry.clean);
}

function extractEarnedMilestones(counts, hasNightWatch) {
    const earned = [];
    if (counts.commits > 0) earned.push('keel-laid');
    if (counts.pushes > 0) earned.push('maiden-voyage');
    if (counts.releases > 0) earned.push('release-crown');
    if (counts.mends > 0) earned.push('mended');
    if (hasNightWatch || counts.hoursActive >= 8) earned.push('long-night');
    return earned;
}

/**
 * Browser helper: extracts a validated scene object from a Chronicle day.
 * - 'symbolic' (default for direct callers) strips all project names, highlights,
 *   villager names, and free text.
 * - 'personalized' includes sanitized top project names, distilled commit/release
 *   themes, earned Day Seals, lead villager names, peak period, and optional dayNote.
 */
export function extractSymbolicSceneFromDay({
    dateKey = null,
    summary = null,
    events = [],
    sky = null,
    castSpriteIds = [],
    castVillagers = [],
    style = 'storybook',
    detailMode = 'symbolic',
    dayNote = '',
} = {}) {
    const safeDateKey = isValidCalendarDateKey(dateKey) ? dateKey : resolveFallbackDateKey();
    const safeStyle = (typeof style === 'string' && ALLOWED_STYLE_SET.has(style)) ? style : 'storybook';
    const safeDetailMode = (typeof detailMode === 'string' && ALLOWED_DETAIL_MODE_SET.has(detailMode))
        ? detailMode
        : 'symbolic';
    const eventList = Array.isArray(events) ? events : [];

    let commits = 0;
    let pushes = 0;
    let releases = 0;
    let mends = 0;
    let errors = 0;
    let compactions = 0;
    let councils = 0;
    let completed = 0;
    const uniqueAgents = new Set();

    const activeHours = new Set();
    let dawnEvents = 0;
    let morningEvents = 0;
    let afternoonEvents = 0;
    let duskEvents = 0;
    let nightEvents = 0;

    for (const ev of eventList) {
        if (!ev || typeof ev !== 'object') continue;
        const kind = String(ev.kind || ev.type || '').trim().toLowerCase();
        if (kind === 'commit') commits += 1;
        else if (kind === 'push' && !ev.outcome) pushes += 1;
        else if (kind === 'release') releases += 1;
        else if (kind === 'mended') mends += 1;
        else if (kind === 'errored') errors += 1;
        else if (kind === 'compacted') compactions += 1;
        else if (kind === 'council') councils += 1;
        else if (kind === 'completed') completed += 1;
        if (ev.agentId) uniqueAgents.add(ev.agentId);

        const ts = Number(ev.ts);
        if (Number.isFinite(ts)) {
            const h = new Date(ts).getHours();
            activeHours.add(h);
            if (h >= 22 || h < 5) nightEvents += 1;
            else if (h < 8) dawnEvents += 1;
            else if (h < 12) morningEvents += 1;
            else if (h < 17) afternoonEvents += 1;
            else duskEvents += 1;
        }
    }

    const dayEvents = morningEvents + afternoonEvents;
    const summaryAgentCount = Array.isArray(summary?.agents)
        ? summary.agents.length
        : (summary?.agents != null ? summary.agents : null);
    const counts = {
        commits: summary?.commits != null ? clampInt(summary.commits) : clampInt(commits),
        pushes: summary?.pushes != null ? clampInt(summary.pushes) : clampInt(pushes),
        releases: summary?.releases != null ? clampInt(summary.releases) : clampInt(releases),
        mends: summary?.mends != null ? clampInt(summary.mends) : clampInt(mends),
        errors: summary?.errors != null ? clampInt(summary.errors) : clampInt(errors),
        compactions: summary?.compactions != null ? clampInt(summary.compactions) : clampInt(compactions),
        councils: summary?.councils != null ? clampInt(summary.councils) : clampInt(councils),
        hoursActive: summary?.hours != null
            ? Math.min(24, clampInt(summary.hours))
            : Math.min(24, clampInt(activeHours.size)),
        turns: summary?.completed != null ? clampInt(summary.completed) : clampInt(completed),
        agents: summaryAgentCount != null ? clampInt(summaryAgentCount) : clampInt(uniqueAgents.size),
    };

    const totalWork = counts.commits + counts.pushes + counts.releases + counts.mends + counts.errors + counts.compactions + counts.councils;
    let arc;
    if (counts.releases > 0) {
        arc = 'release_day';
    } else if (totalWork === 0 && eventList.length === 0) {
        arc = 'quiet';
    } else if (nightEvents > 0 || counts.hoursActive >= 8) {
        arc = 'long_night';
    } else if (duskEvents > 0 && duskEvents >= dayEvents && (counts.pushes > 0 || counts.commits > 0)) {
        arc = 'dusk_push';
    } else if (dawnEvents > 0 && dawnEvents >= dayEvents && duskEvents === 0) {
        arc = 'dawn_shift';
    } else {
        arc = 'day_work';
    }

    let dominantHour = null;
    let peakPeriod = null;
    if (activeHours.size > 0) {
        const buckets = [
            { period: 'night', count: nightEvents, hour: 23 },
            { period: 'dusk', count: duskEvents, hour: 19 },
            { period: 'afternoon', count: afternoonEvents, hour: 15 },
            { period: 'morning', count: morningEvents, hour: 10 },
            { period: 'dawn', count: dawnEvents, hour: 6 },
        ];
        buckets.sort((a, b) => b.count - a.count);
        if (buckets[0].count > 0) {
            peakPeriod = buckets[0].period;
            dominantHour = buckets[0].hour;
        }
    }

    const cleanCast = [];
    const castIndices = [];
    const seen = new Set();
    if (Array.isArray(castSpriteIds)) {
        for (const [index, id] of castSpriteIds.entries()) {
            if (typeof id !== 'string' || !SPRITE_ID_RE.test(id)) continue;
            if (seen.has(id)) continue;
            seen.add(id);
            cleanCast.push(id);
            castIndices.push(index);
            if (cleanCast.length >= MAX_CAST_SIZE) break;
        }
    }

    if (safeDetailMode === 'symbolic') {
        return validateAndSanitizeSceneInput({
            dateKey: safeDateKey,
            style: safeStyle,
            detailMode: 'symbolic',
            season: seasonFromDateKey(safeDateKey),
            sky: resolveSymbolicSky(sky, dominantHour),
            arc,
            counts,
            cast: cleanCast,
        });
    }

    const names = Array.isArray(castVillagers) ? castVillagers : [];
    const cleanVillagers = Array.isArray(castSpriteIds) && castSpriteIds.length
        ? castIndices.filter(index => index < names.length).map(index => sanitizeVillagerName(names[index]))
        : names.map(sanitizeVillagerName).filter(Boolean).slice(0, MAX_VILLAGERS);

    return validateAndSanitizeSceneInput({
        dateKey: safeDateKey,
        style: safeStyle,
        detailMode: 'personalized',
        season: seasonFromDateKey(safeDateKey),
        sky: resolveSymbolicSky(sky, dominantHour),
        arc,
        counts,
        cast: cleanCast,
        projects: extractTopProjects(summary, eventList),
        highlights: extractDayHighlights(eventList),
        milestones: extractEarnedMilestones(counts, nightEvents > 0),
        villagers: cleanVillagers,
        peakPeriod,
        dayNote: sanitizeShortText(dayNote, MAX_DAY_NOTE_LEN),
    });
}
