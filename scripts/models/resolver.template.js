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

// Keep GPT-5 decimal versions distinct even when a longer version has no row.
const numericCodexAliases = new Map(MODEL_REGISTRY.flatMap(row => row.match)
    .filter(alias => /^gpt-5-\d+$/.test(alias))
    .map(alias => [alias, new RegExp(`\\b${alias}\\b`)]));

function matchingRow(model, provider) {
    const candidate = normalizeModel(model);
    const providerKey = registryProvider(provider);
    for (const row of MODEL_REGISTRY) {
        if (providerKey && row.provider !== providerKey) continue;
        const match = row.match.find(alias => numericCodexAliases.get(alias)?.test(candidate) ?? candidate.includes(alias));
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
    const index = text.indexOf(alias);
    if (index < 0) return [];
    // A release date (-MM-DD) and a context tag (-1m) are not versions.
    const suffix = text.slice(index + alias.length).replace(/-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])(?=-|$)/, '');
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

function pricingProvider(model, provider) {
    const candidates = pricingModelCandidates(model);
    const normalizedProvider = registryProvider(provider);
    if (normalizedProvider === 'kimi' || candidates.some(candidate => candidate.includes('kimi'))) return 'kimi';
    if (normalizedProvider === 'deepseek' || candidates.some(candidate => candidate.includes('deepseek'))) return 'deepseek';
    if (normalizedProvider === 'zai' || candidates.some(candidate => candidate.includes('glm'))) return 'zai';
    if (normalizedProvider === 'grok' || candidates.some(candidate => candidate.includes('grok'))) return 'grok';
    if (normalizedProvider === 'gemini' || candidates.some(candidate => candidate.includes('gemini'))) return 'gemini';
    if (normalizedProvider === 'codex' || candidates.some(candidate => candidate.includes('gpt'))) return 'codex';
    if (candidates.some(candidate => candidate.includes('claude'))) return 'claude';
    if (normalizedProvider === 'antigravity' || normalizedProvider === 'agy') return 'gemini';
    return 'claude';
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
    const pricingKey = pricingProvider(model, providerKey);
    const selected = findModelRow(model, pricingKey);
    const newerThanRow = !selected.isDefault && isNewerThanRow(model, selected.row, selected.match);
    // A model without a row of its own is priced like its newest known sibling.
    const sibling = siblingForVersion(model, pricingKey, selected, newerThanRow);
    if (sibling) {
        const match = sibling.match[0];
        return { rate: { match, ...sibling.pricing }, match, isDefault: selected.isDefault, isGuess: true };
    }
    if (selected.isDefault && pricingKey === 'claude' && (providerKey === 'omp' || providerKey === 'opencode')) {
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

function inferredContextProvider(model, provider = '') {
    const candidates = pricingModelCandidates(model);
    if (candidates.some(candidate => candidate.includes('kimi'))) return 'kimi';
    if (candidates.some(candidate => candidate.includes('deepseek'))) return 'deepseek';
    if (candidates.some(candidate => candidate.includes('glm'))) return 'zai';
    if (candidates.some(candidate => candidate.includes('grok'))) return 'grok';
    if (candidates.some(candidate => candidate.includes('gemini'))) return 'gemini';
    if (candidates.some(candidate => candidate.includes('codex') || candidate.includes('gpt'))) return 'codex';
    if (candidates.some(candidate => candidate.includes('claude'))) return 'claude';
    const normalizedProvider = registryProvider(provider);
    if (normalizedProvider === 'antigravity' || normalizedProvider === 'agy') return 'gemini';
    if (normalizedProvider === 'zhipu') return 'zai';
    return normalizedProvider && MODEL_DEFAULTS[normalizedProvider] ? normalizedProvider : null;
}

function contextWindowForModel(model, provider = '') {
    const direct = findModelRow(model, provider);
    const selected = direct.isDefault ? findModelRow(model) : direct;
    const key = selected.row?.provider || inferredContextProvider(model, provider);
    const newerThanRow = !selected.isDefault && isNewerThanRow(model, selected.row, selected.match);
    const sibling = siblingForVersion(model, key, selected, newerThanRow);
    return (sibling || selected.row || MODEL_DEFAULTS[key] || direct.row)?.contextWindow ?? null;
}
