// Zero-PII symbolic story compiler for The Illuminated Chronicle.
//
// Strict structural firewall: accepts ONLY whitelisted symbolic enums,
// bounded integer counts, a YYYY-MM-DD dateKey, and up to 4 official sprite IDs.
// Any unknown key, freeform text field (prompt, repo, project, path, branch,
// message, name, title, etc.), or invalid value throws SceneValidationError (400).

export const ILLUMINATOR_STYLES = Object.freeze({
    woodcut: 'Woodcut Broadsheet',
    manuscript: 'Illuminated Manuscript',
    storybook: '16-Bit Storybook Plate',
    triptych: '4-Panel Pixel Triptych',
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

export const ILLUMINATOR_COUNT_KEYS = Object.freeze([
    'commits',
    'pushes',
    'releases',
    'mends',
    'errors',
    'compactions',
    'councils',
    'hoursActive',
]);

export const SPRITE_ID_RE = /^agent\.[a-z0-9]+\.[a-z0-9]+(\.[a-z0-9]+)?$/;
export const DATE_KEY_RE = /^\d{4}-\d{2}-\d{2}$/;

const ALLOWED_TOP_LEVEL_KEYS = Object.freeze(new Set([
    'dateKey',
    'style',
    'season',
    'sky',
    'arc',
    'counts',
    'cast',
]));

const ALLOWED_STYLE_SET = Object.freeze(new Set(Object.keys(ILLUMINATOR_STYLES)));
const ALLOWED_SEASON_SET = Object.freeze(new Set(ILLUMINATOR_SEASONS));
const ALLOWED_SKY_SET = Object.freeze(new Set(ILLUMINATOR_SKIES));
const ALLOWED_ARC_SET = Object.freeze(new Set(ILLUMINATOR_ARCS));
const ALLOWED_COUNT_SET = Object.freeze(new Set(ILLUMINATOR_COUNT_KEYS));

const MAX_COUNT_VALUE = 9999;
const MAX_CAST_SIZE = 4;
const MAX_RAW_CAST_ENTRIES = 16;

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

/**
 * Strictly validate and sanitize scene input against the zero-PII allowlist.
 * Throws SceneValidationError (statusCode 400) on any unknown key, freeform
 * text field, out-of-range integer, or malformed identifier.
 */
export function validateAndSanitizeSceneInput(raw) {
    if (!isPlainObject(raw)) {
        throw new SceneValidationError('Scene input must be a plain object.');
    }

    for (const key of Object.keys(raw)) {
        if (!ALLOWED_TOP_LEVEL_KEYS.has(key)) {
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
    for (const entry of rawCast) {
        if (typeof entry !== 'string' || !SPRITE_ID_RE.test(entry)) {
            throw new SceneValidationError('Each cast entry must be a valid official sprite ID.');
        }
        if (seenCast.has(entry)) continue;
        seenCast.add(entry);
        cleanCast.push(entry);
        if (cleanCast.length > MAX_CAST_SIZE) {
            throw new SceneValidationError(`cast may contain at most ${MAX_CAST_SIZE} unique sprite IDs.`);
        }
    }

    return Object.freeze({
        dateKey: raw.dateKey,
        style: raw.style,
        season: raw.season,
        sky: raw.sky,
        arc: raw.arc,
        counts: Object.freeze(cleanCounts),
        cast: Object.freeze(cleanCast),
    });
}

// Symbolic village archetypes derived strictly from official sprite IDs.
const ARCHETYPE_BY_SPRITE_BASE = Object.freeze({
    'agent.claude.mythos': Object.freeze({ singular: 'Mythos Oracle', plural: 'Mythos Oracles', article: 'a' }),
    'agent.claude.fable': Object.freeze({ singular: 'Fable Weaver', plural: 'Fable Weavers', article: 'a' }),
    'agent.claude.opus': Object.freeze({ singular: 'Opus Archmage', plural: 'Opus Archmages', article: 'an' }),
    'agent.claude.sonnet': Object.freeze({ singular: 'Sonnet Chronicler', plural: 'Sonnet Chroniclers', article: 'a' }),
    'agent.claude.haiku': Object.freeze({ singular: 'Haiku Scout', plural: 'Haiku Scouts', article: 'a' }),
    'agent.claude.base': Object.freeze({ singular: 'Lantern Scholar', plural: 'Lantern Scholars', article: 'a' }),
    'agent.codex.gpt6astra': Object.freeze({ singular: 'Astra Starweaver', plural: 'Astra Starweavers', article: 'an' }),
    'agent.codex.gpt56sol': Object.freeze({ singular: 'Solar Paladin', plural: 'Solar Paladins', article: 'a' }),
    'agent.codex.gpt56luna': Object.freeze({ singular: 'Lunar Artificer', plural: 'Lunar Artificers', article: 'a' }),
    'agent.codex.gpt56terra': Object.freeze({ singular: 'Terra Warden', plural: 'Terra Wardens', article: 'a' }),
    'agent.codex.gpt55': Object.freeze({ singular: 'Clockwork Knight', plural: 'Clockwork Knights', article: 'a' }),
    'agent.codex.gpt54': Object.freeze({ singular: 'Guild Blacksmith', plural: 'Guild Blacksmiths', article: 'a' }),
    'agent.codex.gpt53spark': Object.freeze({ singular: 'Spark Tinker', plural: 'Spark Tinkers', article: 'a' }),
    'agent.codex.base': Object.freeze({ singular: 'Guild Artificer', plural: 'Guild Artificers', article: 'a' }),
    'agent.gemini.neon': Object.freeze({ singular: 'Neon Alchemist', plural: 'Neon Alchemists', article: 'a' }),
    'agent.gemini.argon': Object.freeze({ singular: 'Argon Astrolabist', plural: 'Argon Astrolabists', article: 'an' }),
    'agent.gemini.carbon': Object.freeze({ singular: 'Carbon Forgemaster', plural: 'Carbon Forgemasters', article: 'a' }),
    'agent.gemini.hydrogen': Object.freeze({ singular: 'Hydrogen Courier', plural: 'Hydrogen Couriers', article: 'a' }),
    'agent.gemini.flash': Object.freeze({ singular: 'Swift Glassblower', plural: 'Swift Glassblowers', article: 'a' }),
    'agent.gemini.base': Object.freeze({ singular: 'Starlight Scribe', plural: 'Starlight Scribes', article: 'a' }),
    'agent.deepseek.reasoner': Object.freeze({ singular: 'Deepwater Sage', plural: 'Deepwater Sages', article: 'a' }),
    'agent.deepseek.pro': Object.freeze({ singular: 'Deepwater Mason', plural: 'Deepwater Masons', article: 'a' }),
    'agent.deepseek.flash': Object.freeze({ singular: 'Tide Runner', plural: 'Tide Runners', article: 'a' }),
    'agent.grok.composer': Object.freeze({ singular: 'Brass Composer', plural: 'Brass Composers', article: 'a' }),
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

function archetypeForSpriteId(spriteId) {
    if (ARCHETYPE_BY_SPRITE_BASE[spriteId]) return ARCHETYPE_BY_SPRITE_BASE[spriteId];
    const parts = spriteId.split('.');
    if (parts.length === 4) {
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

function buildCastPhrase(cast) {
    if (!cast.length) {
        return { phrase: 'the village artisans', archetypes: [] };
    }
    const grouped = [];
    const indexByKey = new Map();
    const archetypes = [];
    for (const spriteId of cast) {
        const arch = archetypeForSpriteId(spriteId);
        archetypes.push(arch.singular);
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
        'Progression: Panel 1 shows arrival under the seasonal sky; Panel 2 shows craft at the forge and archive; Panel 3 shows the climax of work or harbor launch; Panel 4 shows lantern-lit evening calm.',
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

/**
 * Compile a strictly validated symbolic scene into a deterministic English
 * village fable and Nano Banana 3 pixel-art prompt. Always re-validates input
 * through the zero-PII structural firewall.
 */
export function compileChronicleStory(input) {
    const s = validateAndSanitizeSceneInput(input);
    const skyOpener = SKY_PHRASE[s.sky](s.season);
    const { phrase: castPhrase, archetypes: castArchetypes } = buildCastPhrase(s.cast);
    const deeds = buildDeedClauses(s.counts);

    let fable;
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

    const landmark = (s.counts.releases > 0 || s.arc === 'release_day')
        ? 'Center the composition on the medieval stone Harbor quay with a gilded Release Sloop unfurling its sails beside the lighthouse beacon.'
        : (s.counts.mends > 0 || s.counts.commits > 0)
            ? 'Feature the timber-and-stone Village Forge, Archive Keep, and Harbor overlook connected by lantern-lit cobblestone terraces.'
            : 'Feature the serene medieval Archive Keep, stone terraces, and harbor lookout.';

    const castCue = s.cast.length > 0
        ? `Match the exact visual silhouettes, cloaks, hats, and color palettes of the attached reference character portraits (${castArchetypes.join(', ')}).`
        : 'Populate the scene with tiny robed medieval village artisans working peacefully around the harbor and archive.';

    const prompt = [
        `Create a bespoke ClaudeVille Chronicle illustration plate in 16:9 widescreen composition.`,
        STYLE_ART_DIRECTION[s.style],
        `Scene fable: "${fable}"`,
        `Seasonal setting: ${SEASON_VISUAL_CUES[s.season]}.`,
        `Atmosphere and sky: ${SKY_VISUAL_CUES[s.sky]}.`,
        landmark,
        castCue,
        'Use the attached village building sprite as architectural style reference for roof pitch, stonework, and pixel scale.',
        'STRICT VISUAL RULE: Pure visual illustration only — ZERO text, ZERO letters, ZERO numbers, ZERO titles, ZERO speech bubbles, ZERO UI buttons, and ZERO watermarks anywhere in the image.',
    ].join('\n');

    return Object.freeze({
        fable,
        prompt,
        styleLabel: ILLUMINATOR_STYLES[s.style],
        castArchetypes: Object.freeze(castArchetypes),
        referenceSpriteIds: Object.freeze([...s.cast]),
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

/**
 * Browser helper: extracts a strictly zero-PII symbolic scene object from a
 * Chronicle day (stripping all agent names, repos, projects, paths, branches,
 * commit messages, and prompts) and validates it through the structural firewall.
 */
export function extractSymbolicSceneFromDay({
    dateKey = null,
    summary = null,
    events = [],
    sky = null,
    castSpriteIds = [],
    style = 'storybook',
} = {}) {
    const safeDateKey = isValidCalendarDateKey(dateKey) ? dateKey : resolveFallbackDateKey();
    const safeStyle = (typeof style === 'string' && ALLOWED_STYLE_SET.has(style)) ? style : 'storybook';
    const eventList = Array.isArray(events) ? events : [];

    let commits = 0;
    let pushes = 0;
    let releases = 0;
    let mends = 0;
    let errors = 0;
    let compactions = 0;
    let councils = 0;

    const activeHours = new Set();
    let dawnEvents = 0;
    let duskEvents = 0;
    let nightEvents = 0;
    let dayEvents = 0;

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

        const ts = Number(ev.ts);
        if (Number.isFinite(ts)) {
            const h = new Date(ts).getHours();
            activeHours.add(h);
            if (h >= 22 || h < 5) nightEvents += 1;
            else if (h < 8) dawnEvents += 1;
            else if (h >= 17) duskEvents += 1;
            else dayEvents += 1;
        }
    }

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
    if (activeHours.size > 0) {
        if (nightEvents >= dayEvents && nightEvents >= duskEvents && nightEvents >= dawnEvents && nightEvents > 0) {
            dominantHour = 23;
        } else if (duskEvents >= dayEvents && duskEvents >= dawnEvents && duskEvents > 0) {
            dominantHour = 19;
        } else if (dawnEvents >= dayEvents && dawnEvents > 0) {
            dominantHour = 6;
        } else {
            dominantHour = 12;
        }
    }

    const cleanCast = [];
    const seen = new Set();
    if (Array.isArray(castSpriteIds)) {
        for (const id of castSpriteIds) {
            if (typeof id !== 'string' || !SPRITE_ID_RE.test(id)) continue;
            if (seen.has(id)) continue;
            seen.add(id);
            cleanCast.push(id);
            if (cleanCast.length >= MAX_CAST_SIZE) break;
        }
    }

    return validateAndSanitizeSceneInput({
        dateKey: safeDateKey,
        style: safeStyle,
        season: seasonFromDateKey(safeDateKey),
        sky: resolveSymbolicSky(sky, dominantHour),
        arc,
        counts,
        cast: cleanCast,
    });
}
