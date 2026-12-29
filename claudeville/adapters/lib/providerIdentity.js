// Single canonical provider-identity table: session ID prefixes, T3/Hobotnica
// harness aliases, hook/push/state-DB capabilities, and CLI resume commands.
// Zero-dependency CommonJS leaf so adapters, hooks, push, and T3 modules can
// all derive their tables without circular requires.

const PROVIDER_IDENTITY = Object.freeze({
  claude: Object.freeze({
    prefix: '',
    t3Aliases: Object.freeze(['claudeAgent']),
    hooks: true,
    push: 'disk',
    stateDb: true,
    resumeCommand: id => `claude --resume ${id}`,
  }),
  codex: Object.freeze({
    prefix: 'codex-',
    t3Aliases: Object.freeze(['codex']),
    hooks: true,
    push: 'disk',
    stateDb: true,
    resumeCommand: id => `codex resume ${id}`,
  }),
  antigravity: Object.freeze({
    prefix: 'antigravity-',
    t3Aliases: Object.freeze(['antigravity']),
    hooks: true,
    push: 'disk',
    stateDb: true,
    resumeCommand: id => `agy --conversation ${id}`,
  }),
  gemini: Object.freeze({
    prefix: 'gemini-',
    t3Aliases: Object.freeze([]),
    hooks: true,
    push: null,
    stateDb: false,
    resumeCommand: null,
  }),
  grok: Object.freeze({
    prefix: 'grok-',
    t3Aliases: Object.freeze(['grok']),
    hooks: true,
    push: null,
    stateDb: true,
    resumeCommand: id => `grok --resume ${id}`,
  }),
  kimi: Object.freeze({
    prefix: 'kimi-',
    t3Aliases: Object.freeze([]),
    hooks: true,
    push: null,
    stateDb: false,
    resumeCommand: null,
  }),
  opencode: Object.freeze({
    prefix: 'opencode-',
    t3Aliases: Object.freeze([]),
    hooks: true,
    push: null,
    stateDb: false,
    resumeCommand: id => `opencode --session ${id}`,
  }),
  omp: Object.freeze({
    prefix: 'omp-',
    t3Aliases: Object.freeze([]),
    hooks: true,
    push: null,
    stateDb: false,
    resumeCommand: id => `omp --resume=${id}`,
  }),
  deepseek: Object.freeze({
    prefix: 'deepseek-',
    // Only deepseek-cc-mcp thread IDs (`dsth_*`) map to on-disk ClaudeVille sessions.
    // Hobotnica DSH native IDs live in private provider dirs and synthesize `deepseek-hbt-*`.
    diskNativeRe: /^(?:deepseek-)?dsth_/,
    t3Aliases: Object.freeze([]),
    hooks: false,
    push: 'synthetic',
    syntheticDefaultModel: 'deepseek-flash',
    stateDb: false,
    resumeCommand: null,
  }),
  zai: Object.freeze({
    prefix: 'zai-',
    t3Aliases: Object.freeze(['glm-acp', 'acpRegistry_glm_agent']),
    hooks: false,
    push: 'synthetic',
    syntheticDefaultModel: 'glm-5.4',
    stateDb: true,
    resumeCommand: null,
  }),
});

const _t3ParentPrefixes = {};
const _sessionIdPrefixes = {};
const _t3ThreadProviders = {};
const _resumeCommands = {};
const _syntheticDefaultModels = {};

for (const [provider, meta] of Object.entries(PROVIDER_IDENTITY)) {
  if (meta.prefix) _sessionIdPrefixes[provider] = meta.prefix;
  if (meta.t3Aliases.length) {
    _t3ThreadProviders[provider] = meta.t3Aliases;
    for (const alias of meta.t3Aliases) {
      _t3ParentPrefixes[alias] = meta.prefix;
    }
  }
  if (meta.resumeCommand) _resumeCommands[provider] = meta.resumeCommand;
  if (meta.syntheticDefaultModel) _syntheticDefaultModels[provider] = meta.syntheticDefaultModel;
}

const T3_PARENT_PREFIXES = Object.freeze(_t3ParentPrefixes);
const SESSION_ID_PREFIXES = Object.freeze(_sessionIdPrefixes);
const T3_THREAD_PROVIDERS = Object.freeze(_t3ThreadProviders);
const T3_STATE_PROVIDERS = Object.freeze(
  Object.entries(PROVIDER_IDENTITY).filter(([, meta]) => meta.stateDb).map(([provider]) => provider),
);
const HOOK_PROVIDERS = new Set(
  Object.entries(PROVIDER_IDENTITY).filter(([, meta]) => meta.hooks).map(([provider]) => provider),
);
const PUSH_SUPPORTED_PROVIDERS = new Set(
  Object.entries(PROVIDER_IDENTITY).filter(([, meta]) => meta.push !== null).map(([provider]) => provider),
);
const PUSH_DISK_PROVIDERS = new Set(
  Object.entries(PROVIDER_IDENTITY).filter(([, meta]) => meta.push === 'disk').map(([provider]) => provider),
);
const PUSH_SYNTHETIC_PROVIDERS = new Set(
  Object.entries(PROVIDER_IDENTITY).filter(([, meta]) => meta.push === 'synthetic').map(([provider]) => provider),
);
const PUSH_SYNTHETIC_DEFAULT_MODEL = Object.freeze(_syntheticDefaultModels);
const RESUME_COMMANDS = Object.freeze(_resumeCommands);

/**
 * Return the harness provider alias list for a canonical provider, or normalize
 * an explicit alias / alias list into a deduplicated non-empty string array.
 */
function t3ProviderAliases(provider) {
  if (Array.isArray(provider)) {
    return [...new Set(provider.map(item => (typeof item === 'string' ? item.trim() : '')).filter(Boolean))];
  }
  if (typeof provider !== 'string') return [];
  const trimmed = provider.trim();
  if (!trimmed) return [];
  const meta = PROVIDER_IDENTITY[trimmed];
  if (meta?.t3Aliases?.length) return [...meta.t3Aliases];
  return [trimmed];
}

/**
 * Convert a provider's native session ID into its canonical ClaudeVille session ID.
 * Preserves DeepSeek's `dsth_` on-disk rule: non-`dsth_` DeepSeek native IDs return
 * `null` so Hobotnica DSH threads synthesize `deepseek-hbt-*` instead of colliding.
 */
function prefixSessionId(provider, nativeId) {
  if (typeof provider !== 'string' || typeof nativeId !== 'string') return null;
  const trimmed = nativeId.trim();
  if (!trimmed) return null;
  if (!Object.hasOwn(PROVIDER_IDENTITY, provider)) return null;
  const meta = PROVIDER_IDENTITY[provider];
  if (meta.diskNativeRe && !meta.diskNativeRe.test(trimmed)) return null;
  if (!meta.prefix) return trimmed;
  return trimmed.startsWith(meta.prefix) ? trimmed : `${meta.prefix}${trimmed}`;
}

module.exports = {
  HOOK_PROVIDERS,
  PROVIDER_IDENTITY,
  PUSH_DISK_PROVIDERS,
  PUSH_SUPPORTED_PROVIDERS,
  PUSH_SYNTHETIC_DEFAULT_MODEL,
  PUSH_SYNTHETIC_PROVIDERS,
  RESUME_COMMANDS,
  SESSION_ID_PREFIXES,
  T3_PARENT_PREFIXES,
  T3_STATE_PROVIDERS,
  T3_THREAD_PROVIDERS,
  prefixSessionId,
  t3ProviderAliases,
};
