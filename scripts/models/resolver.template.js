function normalizeModel(model) {
    return String(model || '')
        .toLowerCase()
        .replace(/[._]/g, '-')
        .replace(/\s+/g, '-');
}

function pricingModelCandidates(model) {
    const normalized = normalizeModel(model);
    return normalized ? [normalized] : [];
}

function registryProvider(provider) {
    const normalized = String(provider || '').toLowerCase();
    return normalized === 'openai' ? 'codex' : normalized;
}

function escapeRegExp(value) {
    return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// Guard version/decimal boundaries for all aliases with leading or trailing digits
// so longer versions like `glm-5.10` or `gpt-5.45` never match `glm-5-1` / `gpt-5-4`.
const versionedAliasPatterns = new Map(MODEL_REGISTRY.flatMap(row => row.match)
    .filter(alias => /^\d|\d$/.test(alias))
    .map(alias => [alias, new RegExp(
        `${/^\d/.test(alias) ? '(?<![a-z0-9])' : ''}${escapeRegExp(alias)}${/\d$/.test(alias) ? '(?![a-z0-9])' : ''}`,
    )]));

function matchingRow(model, provider) {
    const candidate = normalizeModel(model);
    const providerKey = registryProvider(provider);
    for (const row of MODEL_REGISTRY) {
        if (providerKey && row.provider !== providerKey) continue;
        const match = row.match.find(alias => versionedAliasPatterns.get(alias)?.test(candidate) ?? candidate.includes(alias));
        if (match) return { row, match };
    }
    return null;
}

function findModelRow(model, provider = '') {
    const providerKey = registryProvider(provider);
    const matched = matchingRow(model, providerKey);
    if (matched) return { row: matched.row, isDefault: false, match: matched.match };
    const row = providerKey ? MODEL_DEFAULTS[providerKey] || null : null;
    const pricingKey = row?.pricingKey || providerKey || 'unknown';
    return { row, isDefault: true, match: `default:${pricingKey}` };
}

function versionAfter(text, alias) {
    const pattern = versionedAliasPatterns.get(alias);
    const matchIndex = pattern ? text.search(pattern) : text.indexOf(alias);
    if (matchIndex < 0) return [];
    // A release date (-MM-DD) and a context tag (-1m) are not versions.
    const suffix = text.slice(matchIndex + alias.length).replace(/-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])(?=-|$)/, '');
    const [tail = ''] = suffix.match(/^(?:-\d{1,3}(?![a-z0-9]))+/) || [];
    return tail.split('-').filter(Boolean).map(Number);
}

// `opus-5` also matches a later `opus-5-7` that has no row of its own. The
// match gives it a body, but its price is only the older version's.
function isNewerThanRow(model, row, alias) {
    const seen = versionAfter(normalizeModel(model), alias);
    const known = versionAfter(normalizeModel(row.sample), alias);
    return isLaterVersion(seen, known);
}

function versionTokens(text) {
    const [run = ''] = text.match(/(?<![a-z0-9])\d{1,3}(?:-\d{1,3}(?![a-z0-9]))*(?![a-z0-9])/) || [];
    return run.split('-').filter(Boolean).map(Number);
}

function isLaterVersion(seen, known) {
    for (let i = 0; i < seen.length; i++) {
        if (seen[i] !== known[i]) return seen[i] > (known[i] ?? -1);
    }
    return false;
}

// A family is an alias without its version numbers: `opus`, `gpt-sol`, `glm-flash`.
// `claude-5` is a catch-all, not a family.
const versionedRows = MODEL_REGISTRY.map(row => ({
    row,
    words: row.match[0].split('-').filter(word => !/^\d+$/.test(word)),
    version: versionTokens(row.match[0]),
})).filter(entry => entry.version.length && entry.words.join('-') !== 'claude');

// The newest versioned row of the model's family (the registry lists a family
// newest first), most specific family first.
function newestInFamily(model, providerKey) {
    const words = new Set(normalizeModel(model).split(/[^a-z0-9]+/));
    let best = null;
    for (const entry of versionedRows) {
        if (entry.row.provider !== providerKey || !entry.words.every(word => words.has(word))) continue;
        if (!best || entry.words.length > best.words.length) best = entry;
    }
    return best;
}

export function inferModelProvider(model, provider = '') {
    const normalizedModel = normalizeModel(model);
    if (normalizedModel.includes('kimi')) return 'kimi';
    if (normalizedModel.includes('deepseek')) return 'deepseek';
    if (normalizedModel.includes('glm')) return 'zai';
    if (normalizedModel.includes('grok')) return 'grok';
    if (normalizedModel.includes('gemini')) return 'gemini';
    if (normalizedModel.includes('codex') || normalizedModel.includes('gpt')) return 'codex';
    if (normalizedModel.includes('claude')) return 'claude';
    const normalizedProvider = registryProvider(provider);
    if (normalizedProvider.includes('deepseek')) return 'deepseek';
    if (normalizedProvider.includes('zai') || normalizedProvider.includes('zhipu') || normalizedProvider.includes('glm')) return 'zai';
    if (normalizedProvider.includes('gemini') || normalizedProvider.includes('antigravity') || normalizedProvider === 'agy') return 'gemini';
    if (normalizedProvider.includes('codex')) return 'codex';
    if (normalizedProvider.includes('claude')) return 'claude';
    if (normalizedProvider.includes('kimi')) return 'kimi';
    if (normalizedProvider.includes('grok')) return 'grok';
    return normalizedProvider && MODEL_DEFAULTS[normalizedProvider] ? normalizedProvider : null;
}

function siblingForVersion(model, provider, selected, newerThanRow) {
    if (!newerThanRow && !selected.isDefault) return null;
    const sibling = newestInFamily(model, provider);
    if (sibling && (newerThanRow || isLaterVersion(versionTokens(normalizeModel(model)), sibling.version))) {
        return sibling.row;
    }
    return null;
}

function ratesForModel(model, provider = '') {
    const providerKey = registryProvider(provider);
    const inferredProvider = inferModelProvider(model, providerKey);
    const pricingKey = inferredProvider || 'claude';
    let selected = inferredProvider ? findModelRow(model, inferredProvider) : findModelRow(model);
    if (selected.isDefault && inferredProvider) {
        const agnostic = findModelRow(model);
        if (!agnostic.isDefault) selected = agnostic;
    }
    if (selected.isDefault && !selected.row) {
        selected = findModelRow(model, pricingKey);
    }
    const effectiveProvider = selected.row?.provider || pricingKey;
    const newerThanRow = !selected.isDefault && isNewerThanRow(model, selected.row, selected.match);
    // A model without a row of its own is priced like its newest known sibling.
    const sibling = siblingForVersion(model, effectiveProvider, selected, newerThanRow);
    if (sibling) {
        const match = sibling.match[0];
        return { rate: { match, ...sibling.pricing }, match, isDefault: selected.isDefault, isGuess: true };
    }
    if (selected.isDefault && !inferredProvider && (providerKey === 'omp' || providerKey === 'opencode')) {
        return { rate: null, match: selected.match, isDefault: true };
    }
    return {
        rate: selected.row?.pricing && !selected.isDefault
            ? { match: selected.match, ...selected.row.pricing }
            : selected.row?.pricing || null,
        match: selected.match,
        isDefault: selected.isDefault,
        ...(newerThanRow ? { isGuess: true } : {}),
    };
}

function contextWindowForModel(model, provider = '') {
    const direct = findModelRow(model, provider);
    const selected = direct.isDefault ? findModelRow(model) : direct;
    const key = selected.row?.provider || inferModelProvider(model, provider);
    const newerThanRow = !selected.isDefault && isNewerThanRow(model, selected.row, selected.match);
    const sibling = siblingForVersion(model, key, selected, newerThanRow);
    return (sibling || selected.row || MODEL_DEFAULTS[key] || direct.row)?.contextWindow ?? null;
}
