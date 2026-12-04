import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SCRIPT_DIR, '../..');
const REGISTRY_PATH = path.join(REPO_ROOT, 'claudeville/src/config/models.json');
const TEMPLATE_PATH = path.join(SCRIPT_DIR, 'resolver.template.js');
const OUTPUT_PATH = path.join(REPO_ROOT, 'claudeville/src/config/models.generated.js');
const HEADER = '// GENERATED FROM models.json + scripts/models/resolver.template.js — DO NOT EDIT';
const EXPORTS = [
    'MODEL_REVISION',
    'MODEL_REGISTRY',
    'MODEL_DEFAULTS',
    'normalizeModel',
    'pricingModelCandidates',
    'findModelRow',
    'contextWindowForModel',
    'ratesForModel',
];

function sorted(value) {
    if (Array.isArray(value)) return value.map(sorted);
    if (!value || typeof value !== 'object') return value;
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, sorted(value[key])]));
}

const registry = JSON.parse(fs.readFileSync(REGISTRY_PATH, 'utf8'));
for (const row of registry.models) {
    for (const alias of row.match) {
        if (/[._]/.test(alias)) {
            throw new Error(`${row.id}: model alias "${alias}" must use hyphens instead of dots or underscores`);
        }
    }
}

const template = fs.readFileSync(TEMPLATE_PATH, 'utf8').trim();
const models = registry.models.map(row => `    ${JSON.stringify(sorted(row))}`).join(',\n');
const defaults = Object.entries(sorted(registry.defaults))
    .map(([provider, row]) => `    ${JSON.stringify(provider)}: ${JSON.stringify(row)}`).join(',\n');
const expected = `${HEADER}

const MODEL_REVISION = ${JSON.stringify(registry.revision)};
const MODEL_REGISTRY = [
${models}
];
const MODEL_DEFAULTS = {
${defaults}
};

${template}

export { ${EXPORTS.join(', ')} };
`;

if (process.argv.includes('--check')) {
    const actual = fs.existsSync(OUTPUT_PATH) ? fs.readFileSync(OUTPUT_PATH, 'utf8') : null;
    if (actual !== expected) {
        console.error(`Generated model registry is stale: ${path.relative(REPO_ROOT, OUTPUT_PATH)}`);
        process.exitCode = 1;
    }
} else {
    fs.writeFileSync(OUTPUT_PATH, expected);
}
