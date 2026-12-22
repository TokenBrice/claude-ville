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
    const [tail = ''] = text.slice(text.indexOf(alias) + alias.length).match(/^(?:-\d{1,3}(?!\d))+/) || [];
    return tail.split('-').filter(Boolean).map(Number);
}

// `opus-5` also matches a later `opus-5-7` that has no row of its own. The
// match gives it a body, but its price is only the older version's.
function isNewerThanRow(model, row, alias) {
    const seen = versionAfter(normalizeModel(model), alias);
    const known = versionAfter(normalizeModel(row.sample), alias);
    for (let i = 0; i < seen.length; i++) {
        if (seen[i] !== known[i]) return seen[i] > (known[i] ?? -1);
    }
    return false;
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

function ratesForModel(model, provider = '') {
    const providerKey = registryProvider(provider);
    const pricingKey = pricingProvider(model, providerKey);
    const selected = findModelRow(model, pricingKey);
    if (selected.isDefault && pricingKey === 'claude' && (providerKey === 'omp' || providerKey === 'opencode')) {
        return { rate: null, match: selected.match, isDefault: true };
    }
    return {
        rate: selected.row?.pricing && !selected.isDefault
            ? { match: selected.match, ...selected.row.pricing }
            : selected.row?.pricing || null,
        match: selected.match,
        isDefault: selected.isDefault,
        ...(!selected.isDefault && isNewerThanRow(model, selected.row, selected.match) ? { isGuess: true } : {}),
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
    if (!direct.isDefault) return direct.row?.contextWindow ?? null;
    const modelMatch = findModelRow(model);
    if (!modelMatch.isDefault) return modelMatch.row?.contextWindow ?? null;
    const inferredProvider = inferredContextProvider(model, provider);
    if (inferredProvider) {
        const inferred = findModelRow(model, inferredProvider);
        if (inferred.row) return inferred.row.contextWindow ?? null;
    }
    return direct.row?.contextWindow ?? null;
}
