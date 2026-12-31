/**
 * Adapter registry
 * Registers and manages all AI coding CLI adapters
 */
const { ClaudeAdapter, sanitizeTaskSubject } = require('./claude');
const { CodexAdapter } = require('./codex');
const { GeminiAdapter } = require('./gemini');
const { GrokAdapter } = require('./grok');
const { KimiAdapter } = require('./kimi');
const { OpenCodeAdapter } = require('./opencode');
const { OmpAdapter } = require('./omp');
const { DeepSeekAdapter } = require('./deepseek');
const { GlmAdapter } = require('./glm');
const { AntigravityAdapter } = require('./antigravity');
const { execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { getJsonlDiagnostics, trimCache, mcpProcessParent, observeReads, sessionReadPaths, TORN_JSON } = require('./shared');
const { decorateSessionPresentation } = require('./sessionPresentation');
const { normalizeDialogue } = require('./dialogue');
const { hookOverlay, sessionAliases, latestSessionHook, mergeOverlay, withoutLauncherWait, HOOK_MERGE_WINDOW_MS } = require('./hooks');
const { foldHobotnicaPush, getHobotnicaDetail, normalizeChiefOfStaffScope, PUSH_STALE_TTL_MS, withThreadProject } = require('./hobotnicaPush');
const { T3_THREAD_PROVIDERS } = require('./lib/providerIdentity');
const { normalizedIdsKey, parseTs, readT3RootThreadStates } = require('./lib/t3Lineage');
const { pollStateDbChanges, resetT3ColdBusyBackoff, T3_WAL_REQUERY_MS } = require('./lib/t3StateDb');
const { normalizeToolResults } = require('./toolResults');
const { classifyPendingTool, TurnState, WaitReason } = require('./turnState');
const {
  getGitEnrichmentPerfStats,
  invalidateGitStatusCaches,
  inferUnpushedGitEventsForSessions,
  isGitEnrichmentDisabled,
  normalizeProjectPath,
  resolveRepoIdentity,
} = require('./gitEvents');

const adapters = [
  new ClaudeAdapter(),
  new CodexAdapter(),
  new GeminiAdapter(),
  new GrokAdapter(),
  new KimiAdapter(),
  new OpenCodeAdapter(),
  new OmpAdapter(),
  new DeepSeekAdapter(),
  new GlmAdapter(),
  new AntigravityAdapter(),
];

const ADAPTER_BY_PROVIDER = Object.fromEntries(adapters.map((adapter) => [adapter.provider, adapter]));
const SYNTHETIC_PROVIDERS = Object.freeze([
  {
    provider: 'git',
    name: 'Git Repository',
    homeDir: null,
    synthetic: true,
    supportsDetail: true,
    supportsWatchPaths: false,
    detailReason: 'Synthetic repository git sessions do not have provider transcript details.',
  },
]);
// Aligned with the server's 2s BROADCAST_POLL_INTERVAL so interval broadcasts
// never serve a list staler than one poll tick.
const SESSION_LIST_CACHE_TTL_MS = 2000;
// The watch manager waits three scan durations between scans, so once scans
// cost more than 667 ms a fixed two-second TTL expires before every pass and
// each one becomes a full sweep. Stretch a clean provider's TTL with the cost
// of sweeping them all, up to the 30-second reconciliation. The cap also
// outlasts the longest scan backoff (15 s).
const PROVIDER_SCAN_TTL_FACTOR = 15;
const PROVIDER_SCAN_TTL_MAX_MS = 30_000;
const SESSION_DETAIL_CACHE_TTL_MS = 5000;
const SESSION_DETAIL_MAX_CACHE = 256;
const DEGRADED_RETENTION_MS = 60_000;
// Repository discovery is a cold fallback, not active-session state. Watcher
// descriptors and per-project Git signatures handle live changes, so avoid
// rescanning the checkout root (and spawning rev-parse) every five seconds.
const REPOSITORY_SCAN_CACHE_TTL_MS = 5 * 60 * 1000;
const REPOSITORY_SCAN_MAX_PROJECTS = Math.max(1, Number(process.env.CLAUDEVILLE_REPOSITORY_SCAN_MAX || 80) || 80);
const DIRTY_KINDS = new Set(['transcript', 'discovery', 'metadata', 'teams', 'git', 'reconcile']);
const REPOSITORY_SCAN_ROOT = process.env.CLAUDEVILLE_REPOSITORY_SCAN_ROOT
  || path.join(os.homedir(), 'Documents', 'git');
const ERROR_CODE_MAX_LENGTH = 48;

const _providerHealth = new Map(adapters.map((adapter) => [adapter.provider, {
  id: adapter.provider,
  name: adapter.name,
  health: 'unavailable',
  sessions: 0,
  lastScanStartedAt: null,
  lastSuccessAt: null,
  errorCode: null,
  watchState: 'unavailable',
  skippedLines: 0,
}]));

const _sessionListCache = {
  threshold: null,
  sessions: [],
  normalizedSessions: null,
  normalizedThreshold: null,
};
const _sessionsByProvider = new Map();
// Keep the actual per-session scan time and transcript paths off the wire.
const _sessionObservations = new WeakMap();
const _dirtySessionProviders = new Set();
// provider -> { lastScannedAt, durationMs } of its last completed scan.
const _providerScans = new Map();
// Git state changed: enrich the cached provider rows again, without a rescan.
let _gitEnrichmentDirty = false;

function providerScanTtlMs() {
  let sweepMs = 0;
  for (const { durationMs } of _providerScans.values()) sweepMs += durationMs;
  return Math.min(PROVIDER_SCAN_TTL_MAX_MS, Math.max(SESSION_LIST_CACHE_TTL_MS, sweepMs * PROVIDER_SCAN_TTL_FACTOR));
}

function providerScanExpired(provider, now, ttlMs) {
  const scan = _providerScans.get(provider);
  if (!scan) return true;
  // A failed provider is retried, and an absent one looked for, at the base
  // TTL: neither can rely on its watchers to report a change.
  const { health } = _providerHealth.get(provider);
  const limit = health === 'degraded' || health === 'unavailable' ? SESSION_LIST_CACHE_TTL_MS : ttlMs;
  return now - scan.lastScannedAt >= limit;
}

function sameObservedValue(left, right) {
  if (left === right) return true;
  if (!left || !right || typeof left !== 'object' || typeof right !== 'object') return false;
  if (Array.isArray(left) !== Array.isArray(right)) return false;
  if (Array.isArray(left)) {
    return left.length === right.length && left.every((item, index) => sameObservedValue(item, right[index]));
  }
  const keys = Object.keys(left);
  return keys.length === Object.keys(right).length
    && keys.every(key => Object.hasOwn(right, key) && sameObservedValue(left[key], right[key]));
}

// SV-5 — a rescan that observes a session exactly as before keeps its
// freshness object, so the wire does not report every villager as changed
// on every delta. `freshness.observedAt` is then when this content was first
// observed; clients read `signalObservedAt` first.
function carryFreshness(previous, session) {
  if (previous?.freshness?.state !== 'fresh') return session;
  const keys = Object.keys(session);
  if (keys.length !== Object.keys(previous).length) return session;
  const same = keys.every(key => key === 'freshness' || (Object.hasOwn(previous, key) && sameObservedValue(previous[key], session[key])));
  if (same) session.freshness = previous.freshness;
  return session;
}

function retainStaleSessions(sessions, now) {
  return sessions.flatMap(session => {
    const observation = _sessionObservations.get(session);
    const observedAt = observation?.at ?? session.freshness.observedAt;
    const ageMs = now - observedAt;
    if (ageMs >= DEGRADED_RETENTION_MS) return [];
    const stale = { ...session, freshness: { state: 'stale', observedAt, ageMs } };
    if (observation) _sessionObservations.set(stale, observation);
    return [stale];
  });
}

function sessionReadError(failedPaths, files) {
  if (!failedPaths.size || !files) return null;
  for (const file of files) {
    for (let ancestor = file; ; ancestor = path.dirname(ancestor)) {
      if (failedPaths.has(ancestor)) return failedPaths.get(ancestor);
      if (path.dirname(ancestor) === ancestor) break;
    }
  }
  return null;
}

function checkAvailability(adapter) {
  const { value, providerError, failedPaths } = observeReads(() => adapter.isAvailable());
  const code = providerError || (!value && failedPaths.values().next().value);
  if (code) throw Object.assign(new Error('Provider availability failed'), { code });
  // /api/providers can precede the first collection. Report a discovered
  // provider as present without inventing a scan or a successful observation.
  const health = _providerHealth.get(adapter.provider);
  if (value && health?.health === 'unavailable' && health.lastScanStartedAt == null) {
    updateProviderHealth(adapter, { health: 'empty', watchState: 'pending' });
  }
  return { available: value, availabilityFailures: failedPaths };
}

const _sessionDetailCache = new Map();
const _repositoryScanCache = {
  at: 0,
  projects: [],
};

function boundedErrorCode(err, fallback) {
  const source = typeof err?.code === 'string' && err.code ? err.code : fallback;
  const normalized = String(source || fallback)
    .toUpperCase()
    .replace(/[^A-Z0-9_-]+/g, '_')
    .replace(/^_+|_+$/g, '');
  return (normalized || fallback).slice(0, ERROR_CODE_MAX_LENGTH);
}

function providerSkippedLines(provider) {
  const count = Number(getJsonlDiagnostics()[provider]?.skippedLines);
  return Number.isFinite(count) && count > 0 ? Math.floor(count) : 0;
}

function updateProviderHealth(adapter, updates) {
  const current = _providerHealth.get(adapter.provider);
  if (!current) return;
  Object.assign(current, updates, {
    skippedLines: providerSkippedLines(adapter.provider),
  });
}

function recordProviderUnavailable(adapter) {
  updateProviderHealth(adapter, {
    health: 'unavailable',
    sessions: 0,
    errorCode: null,
    watchState: 'unavailable',
  });
}

function recordProviderFailure(adapter, errorCode, updates = {}) {
  updateProviderHealth(adapter, {
    health: 'degraded',
    errorCode,
    ...updates,
  });
}

function getProviderHealth() {
  return adapters.map((adapter) => ({ ..._providerHealth.get(adapter.provider) }));
}

function normalizeProviderId(provider, fallback = 'claude') {
  return String(provider || fallback).toLowerCase();
}
const SESSION_TASK_LIMIT = 12;
const SESSION_TODO_LIMIT = 64;

function normalizeTaskProgress(value) {
  if (!value || typeof value !== 'object') return null;
  const total = Number(value.total);
  const done = Number(value.done);
  if (!Number.isFinite(total) || !Number.isFinite(done)) return null;
  const normalizedTotal = Math.max(0, Math.trunc(total));
  const source = value.source === 'exact' || value.source === 'inferred'
    ? value.source
    : null;
  if (!source) return null;
  return {
    done: Math.min(normalizedTotal, Math.max(0, Math.trunc(done))),
    total: normalizedTotal,
    source,
  };
}

const CREW_PROGRESS_SOURCES = new Set(['workflow', 'hobotnica']);

function normalizeCrewProgress(value) {
  if (!CREW_PROGRESS_SOURCES.has(value?.source)) return null;
  const count = field => Math.max(0, Math.trunc(Number(value[field])) || 0);
  const started = count('started');
  if (!started) return null;
  const done = Math.min(started, count('done'));
  return {
    started,
    done,
    failed: Math.min(started - done, count('failed')),
    phase: normalizeWorkflowPhase(value.phase),
    source: value.source,
  };
}

function normalizeCrewCost(value) {
  const { usd, agents } = value || {};
  if (!Number.isFinite(usd) || usd < 0 || !Number.isInteger(agents) || agents < 1) return null;
  return { usd, agents, availability: value.availability === 'observed' ? 'observed' : 'partial' };
}

function normalizeWorkflowPhase(value) {
  return typeof value === 'string' && value.trim() ? value.trim().slice(0, 80) : null;
}

function normalizeTasks(value) {
  if (!Array.isArray(value)) return [];
  return value.slice(0, SESSION_TASK_LIMIT).flatMap((task) => {
    const subject = sanitizeTaskSubject(task?.subject);
    if (!subject) return [];
    const status = String(task?.status || 'unknown')
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 64) || 'unknown';
    return [{ subject, status }];
  });
}

function normalizeTodos(value) {
  if (!Array.isArray(value)) return [];
  return value.slice(0, SESSION_TODO_LIMIT).flatMap((todo) => {
    if (!todo || typeof todo !== 'object') return [];
    const rawSubject = typeof todo.subject === 'string' && todo.subject.trim()
      ? todo.subject
      : (typeof todo.content === 'string' ? todo.content : '');
    const subject = rawSubject
      .replace(/[\u0000-\u001f\u007f]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 200);
    if (!subject) return [];
    const rawStatus = typeof todo.status === 'string' ? todo.status.trim().toLowerCase() : '';
    let status = 'pending';
    if (rawStatus === 'completed' || rawStatus === 'complete' || rawStatus === 'done' || rawStatus === 'skipped') {
      status = 'completed';
    } else if (rawStatus === 'in_progress' || rawStatus === 'in-progress' || rawStatus === 'running') {
      status = 'in_progress';
    }
    const phase = typeof todo.phase === 'string' && todo.phase.trim()
      ? todo.phase.trim().slice(0, 80)
      : null;
    return [{ subject, status, phase }];
  });
}

function normalizeHobotnicaMeta(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const bounded = (raw, max = 256) => (typeof raw === 'string' && raw.trim() ? raw.trim().slice(0, max) : null);
  const threadId = bounded(value.threadId, 256);
  if (!threadId) return null;
  const chiefOfStaffScope = normalizeChiefOfStaffScope(value.chiefOfStaffScope);
  return {
    instanceId: bounded(value.instanceId, 128),
    threadId,
    childThreadId: bounded(value.childThreadId, 256),
    subagentId: bounded(value.subagentId, 256),
    parentThreadId: bounded(value.parentThreadId, 256),
    waveId: bounded(value.waveId, 128),
    pushOnly: value.pushOnly === true,
    ...(chiefOfStaffScope ? { chiefOfStaffScope } : {}),
  };
}

// The tier has one value per session: the thread identity repeats the row's.
function withChiefOfStaffScope(session, chiefOfStaffScope) {
  if (!session.hobotnica) return { ...session, chiefOfStaffScope };
  const { chiefOfStaffScope: _previous, ...hobotnica } = session.hobotnica;
  return {
    ...session,
    chiefOfStaffScope,
    hobotnica: chiefOfStaffScope ? { ...hobotnica, chiefOfStaffScope } : hobotnica,
  };
}

const COMPACTION_MAX_RECORDS = 4;
const COMPACTION_PRE_TOKENS_MAX = 10_000_000;
const COMPACTION_DURATION_MAX_MS = 3_600_000;

function normalizeCompactions(session, provider) {
  if (provider !== 'claude' || !Array.isArray(session?.compactions)) {
    return { compactions: null, compactionCount: null };
  }
  const sanitized = [];
  for (const item of session.compactions) {
    if (!item || typeof item !== 'object') continue;
    const at = Number(item.at);
    const preTokens = item.preTokens;
    if (!Number.isFinite(at) || at <= 0) continue;
    if (typeof preTokens !== 'number' || !Number.isInteger(preTokens)
      || preTokens < 1 || preTokens > COMPACTION_PRE_TOKENS_MAX) continue;
    const postTokens = typeof item.postTokens === 'number'
      && Number.isInteger(item.postTokens)
      && item.postTokens >= 0
      && item.postTokens <= preTokens
      ? item.postTokens
      : null;
    const durationMs = typeof item.durationMs === 'number'
      && Number.isInteger(item.durationMs)
      && item.durationMs >= 0
      && item.durationMs <= COMPACTION_DURATION_MAX_MS
      ? item.durationMs
      : null;
    const trigger = item.trigger === 'manual' || item.trigger === 'auto'
      ? item.trigger
      : 'unknown';
    sanitized.push({ at, trigger, preTokens, postTokens, durationMs });
  }
  const compactions = sanitized.slice(-COMPACTION_MAX_RECORDS);
  const rawCount = session?.compactionCount;
  const compactionCount = typeof rawCount === 'number' && Number.isInteger(rawCount) && rawCount >= compactions.length
    ? rawCount
    : compactions.length;
  return { compactions, compactionCount };
}

function normalizeSession(rawSession, context = {}) {
  const session = withoutLauncherWait(rawSession);
  const provider = normalizeProviderId(session?.provider, context.provider || 'unknown');
  // Check the explicit source before unknown sources default to transcript.
  const transcriptQuestion = session?.signalSource === 'transcript'
    && session.signalCertainty === 'observed'
    && !session.sessionEndedAt
    && session.turnState === TurnState.TOOL_PENDING
    && session.waitReason === WaitReason.QUESTION
    && classifyPendingTool({ tool: session.pendingTool, provider }).reason === WaitReason.QUESTION;
  const { compactions, compactionCount } = normalizeCompactions(session, provider);
  const workingSet = Array.isArray(session?.workingSet)
    ? session.workingSet.slice(0, 16).flatMap((item) => {
      const itemPath = typeof item?.path === 'string' ? item.path.trim() : '';
      const op = item?.op === 'read' || item?.op === 'write' ? item.op : null;
      const source = ['hook', 'transcript', 'push'].includes(item?.source) ? item.source : null;
      const at = Number(item?.at);
      if (!itemPath || !op || !source || !Number.isFinite(at)) return [];
      return [{ path: itemPath, op, at, source }];
    })
    : [];
  const normalized = decorateSessionPresentation(withChiefOfStaffScope({
    ...session,
    sessionId: String(session?.sessionId || ''),
    provider,
    agentId: session?.agentId ?? null,
    agentType: session?.agentType || 'main',
    agentName: session?.agentName ?? session?.name ?? null,
    // Absolute projects are resolved once (no trailing slash or `..`), so
    // every git cache keys one spelling of a path.
    project: typeof session?.project === 'string' ? normalizeProjectPath(session.project) ?? session.project : (session?.project ?? null),
    model: session?.model || provider,
    status: session?.status || 'active',
    lastActivity: Number(session?.lastActivity) || 0,
    lastTool: session?.lastTool ?? null,
    lastToolInput: session?.lastToolInput ?? null,
    lastMessage: session?.lastMessage ?? null,
    // Null dialogue keeps the world silent when the adapter has no speech.
    dialogue: normalizeDialogue(session?.dialogue),
    tokenUsage: session?.tokenUsage ?? session?.tokens ?? session?.usage ?? null,
    parentSessionId: session?.parentSessionId ?? null,
    subagentKind: typeof session?.subagentKind === 'string' && session.subagentKind.trim()
      ? session.subagentKind.trim().slice(0, 128)
      : null,
    taskProgress: normalizeTaskProgress(session?.taskProgress),
    tasks: normalizeTasks(session?.tasks),
    todos: normalizeTodos(session?.todos),
    reasoningEffort: session?.reasoningEffort ?? null,
    workflowId: session?.workflowId ?? null,
    workflowName: session?.workflowName ?? null,
    workflowPhase: normalizeWorkflowPhase(session?.workflowPhase),
    crewProgress: normalizeCrewProgress(session?.crewProgress),
    crewCost: normalizeCrewCost(session?.crewCost),
    compactions,
    compactionCount,
    permissionMode: session?.permissionMode ?? null,
    turnState: session?.turnState ?? 'unknown',
    pendingTool: session?.pendingTool ?? null,
    pendingSince: session?.pendingSince != null && Number.isFinite(Number(session.pendingSince)) ? Number(session.pendingSince) : null,
    awaitingSince: session?.awaitingSince != null && Number.isFinite(Number(session.awaitingSince)) ? Number(session.awaitingSince) : null,
    turnStartedAt: session?.turnStartedAt !== null
      && session?.turnStartedAt !== undefined
      && Number.isFinite(Number(session.turnStartedAt))
      ? Number(session.turnStartedAt)
      : null,
    sessionEndedAt: session?.sessionEndedAt != null
      && Number.isFinite(Number(session.sessionEndedAt))
      && Number(session.sessionEndedAt) > 0
      ? Number(session.sessionEndedAt)
      : null,
    lastTurnDurationMs: session?.lastTurnDurationMs !== null
      && session?.lastTurnDurationMs !== undefined
      && Number.isFinite(Number(session.lastTurnDurationMs))
      ? Math.max(0, Number(session.lastTurnDurationMs))
      : null,
    signalObservedAt: session?.signalObservedAt ?? session?.pendingSince ?? session?.awaitingSince ?? session?.lastActivity ?? null,
    signalCertainty: session?.signalCertainty || (session?.turnState && session.turnState !== 'unknown' ? 'observed' : 'unavailable'),
    signalSource: ['hook', 'registry', 'push'].includes(session?.signalSource) ? session.signalSource : 'transcript',
    promptDetail: (session?.signalSource === 'hook' || session?.signalSource === 'push' || transcriptQuestion)
      && typeof session?.promptDetail === 'string'
      ? session.promptDetail.slice(0, 200)
      : undefined,
    workingSet,
    lastResults: normalizeToolResults(session?.lastResults),
    waitReason: session?.waitReason ?? null,
    waveId: typeof session?.waveId === 'string' && session.waveId.trim()
      ? session.waveId.trim().slice(0, 128)
      : null,
    supersedes: typeof session?.supersedes === 'string' && session.supersedes.trim()
      ? session.supersedes.trim().slice(0, 256)
      : null,
    hobotnica: normalizeHobotnicaMeta(session?.hobotnica),
    resident: session?.resident === true,
    userNamed: session?.userNamed === true,
    sendMessages: Array.isArray(session?.sendMessages) ? session.sendMessages : [],
    gitEvents: Array.isArray(session?.gitEvents) ? session.gitEvents : [],
  }, normalizeChiefOfStaffScope(session?.chiefOfStaffScope ?? session?.hobotnica?.chiefOfStaffScope)));
  // Deltas compare enumerable keys. Match the JSON shape before comparing.
  for (const key of Object.keys(normalized)) {
    if (normalized[key] === undefined) delete normalized[key];
  }
  return normalized;
}

function normalizeDetail(detail, context = {}) {
  const value = detail && typeof detail === 'object' ? detail : {};
  return {
    ...value,
    provider: normalizeProviderId(value.provider, context.provider || 'claude'),
    sessionId: String(value.sessionId || context.sessionId || ''),
    project: value.project ?? context.project ?? '',
    toolHistory: Array.isArray(value.toolHistory) ? value.toolHistory : [],
    messages: Array.isArray(value.messages) ? value.messages : [],
    tokenUsage: value.tokenUsage ?? value.tokens ?? value.usage ?? null,
    gitEvents: Array.isArray(value.gitEvents) ? value.gitEvents : [],
    agentName: value.agentName ?? value.name ?? null,
    finalMessage: value.finalMessage ?? null,
    resumeCommand: value.resumeCommand ?? null,
  };
}

function getAdapterMetadata({ includeUnavailable = true } = {}) {
  const adapterMetadata = adapters
    .filter((adapter) => {
      if (includeUnavailable) return true;
      try {
        return checkAvailability(adapter).available;
      } catch (err) {
        recordProviderFailure(adapter, boundedErrorCode(err, 'ADAPTER_AVAILABILITY_FAILED'));
        return false;
      }
    })
    .map((adapter) => ({
      name: adapter.name,
      provider: adapter.provider,
      homeDir: adapter.homeDir,
      synthetic: false,
      supportsDetail: typeof adapter.getSessionDetail === 'function',
      supportsWatchPaths: typeof adapter.getWatchPaths === 'function',
    }));
  return [...adapterMetadata, ...SYNTHETIC_PROVIDERS];
}

function isKnownSessionDetailProvider(provider) {
  const normalizedProvider = normalizeProviderId(provider, '');
  return getAdapterMetadata()
    .some((metadata) => metadata.provider === normalizedProvider && metadata.supportsDetail);
}

function runGit(args) {
  return execFileSync('git', args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
    timeout: 750,
  }).trim();
}

// A linked worktree's git dir has no config of its own: remotes live in the
// common dir, which every checkout of the repository shares.
function resolveGitConfigPath(project) {
  const identity = resolveRepoIdentity(project);
  return identity ? path.join(identity.commonDir, 'config') : null;
}

function hasGitHubRemote(project) {
  const configPath = resolveGitConfigPath(project);
  if (!configPath) return false;

  try {
    const config = fs.readFileSync(configPath, 'utf8');
    return /url\s*=\s*.*github\.com[:/]/i.test(config);
  } catch {
    return false;
  }
}

function discoverGitHubProjects(root) {
  if (!root) return [];
  let entries = [];
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return [];
  }

  const projects = [];
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (entry.name.startsWith('.')) continue;
    const candidate = path.join(root, entry.name);
    let stat = null;
    try {
      stat = entry.isSymbolicLink() ? fs.statSync(candidate) : null;
    } catch {
      continue;
    }
    if (!entry.isDirectory() && !(stat && stat.isDirectory())) continue;
    if (!hasGitHubRemote(candidate)) continue;
    projects.push(candidate);
    if (projects.length >= REPOSITORY_SCAN_MAX_PROJECTS) break;
  }
  return projects;
}

function getRepositoryScanProjects() {
  const now = Date.now();
  if ((now - _repositoryScanCache.at) < REPOSITORY_SCAN_CACHE_TTL_MS) {
    return _repositoryScanCache.projects;
  }

  const projects = [];
  try {
    const root = runGit(['rev-parse', '--show-toplevel']);
    if (root) projects.push(root);
  } catch {
    // ClaudeVille can run outside a git checkout, so repo scanning is optional.
  }
  projects.push(...discoverGitHubProjects(REPOSITORY_SCAN_ROOT));

  _repositoryScanCache.at = now;
  _repositoryScanCache.projects = [...new Set(projects)];
  return _repositoryScanCache.projects;
}

const mcpParents = new Map();

function linkMcpSession(session) {
  const adapter = ADAPTER_BY_PROVIDER[session.provider];
  if (!adapter?.getMcpJobs || !session.agentId || session.parentSessionId) return session;
  const thread = `${session.provider}:${session.agentId}`;
  const cached = mcpParents.get(thread);
  if (session.subagentKind !== 'mcp' && !cached) return session;
  const jobs = adapter.getMcpJobs(session.agentId) || [];
  const claude = ADAPTER_BY_PROVIDER.claude;
  const fleet = session.provider === 'zai' ? 'glm' : session.provider;
  let parent = null;
  if (claude?.jobLeads) {
    for (let i = jobs.length - 1; i >= 0 && !parent; i--) {
      parent = claude.jobLeads.get(`${fleet}:${jobs[i].jobId}`);
    }
  }
  parent ||= cached?.parentSessionId;
  if (claude?.processLeads) {
    for (let i = jobs.length - 1; i >= 0 && !parent; i--) {
      parent = mcpProcessParent(jobs[i], claude.processLeads, claude.readProcess);
    }
  }
  if (!parent) return session;
  const agentName = jobs.findLast(job => job.label)?.label || cached?.agentName || session.agentName;
  const link = { parentSessionId: parent, agentType: 'sub-agent', subagentKind: 'mcp', agentName };
  mcpParents.delete(thread);
  mcpParents.set(thread, link);
  trimCache(mcpParents, 4096);
  return { ...session, ...link };
}

const THREAD_PROVIDERS = T3_THREAD_PROVIDERS;

// The Hobotnica or T3 Code thread that runs a session: whether it is a delegate,
// when the operator settled, archived or deleted it, and `chiefOfStaffScope` when
// it is a Chief of Staff. Null when neither runs it; `unavailable: true` when a
// state database could not be read and nothing is known. Pass one `batch` object,
// whose `sessions` lists every session to be asked about, across calls: each
// provider is then queried once for all of them.
function orchestratedThreadState(session, batch = { sessions: [session] }) {
  const aliases = THREAD_PROVIDERS[session?.provider];
  if (!aliases?.length) return null;
  batch.results ??= new Map();
  let result = batch.results.get(session.provider);
  if (!result) {
    const peers = batch.sessions.filter(peer => peer?.provider === session.provider);
    result = readT3RootThreadStates(aliases, peers.flatMap(sessionAliases));
    batch.results.set(session.provider, result);
  }
  const alias = normalizedIdsKey(sessionAliases(session)).find(id => result.states.has(id));
  const state = result.states.get(alias);
  if (!state) return result.unavailable ? { isSubagent: false, settledAt: null, unavailable: true } : null;
  return {
    isSubagent: state.isSubagent,
    settledAt: parseTs(state.settledAt || state.archivedAt || state.deletedAt) || null,
    ...(state.threadId ? { threadId: state.threadId } : {}),
    ...(state.projectPath ? { projectPath: state.projectPath } : {}),
    ...(state.chiefOfStaffScope ? { chiefOfStaffScope: state.chiefOfStaffScope } : {}),
  };
}

const _leadThreads = new Map(); // sessionId → last thread read, for a locked database

// The state database names each Chief of Staff before any push frame arrives and
// again after a restart. A thread it knows answers for the row, so a tier that
// moved to another thread leaves this one.
function enrichThreadLeads(sessions) {
  const batch = { sessions: sessions.filter(isThreadLead) };
  if (batch.sessions.length === 0) return sessions;
  const candidates = new Set(batch.sessions);
  return sessions.map((session) => {
    if (!candidates.has(session)) return session;
    let thread = orchestratedThreadState(session, batch);
    if (thread?.unavailable) {
      thread = _leadThreads.get(session.sessionId);
    } else {
      _leadThreads.delete(session.sessionId);
      if (thread) {
        _leadThreads.set(session.sessionId, thread);
        trimCache(_leadThreads, 256);
      }
    }
    if (!thread) return session;
    const scope = normalizeChiefOfStaffScope(thread.chiefOfStaffScope);
    let lead = withThreadProject(session, thread.projectPath);
    if (thread.threadId && !lead.hobotnica?.threadId) {
      lead = { ...lead, hobotnica: normalizeHobotnicaMeta({ ...lead.hobotnica, threadId: thread.threadId }) };
    }
    return scope === lead.chiefOfStaffScope && scope === (lead.hobotnica?.chiefOfStaffScope ?? null)
      ? lead : withChiefOfStaffScope(lead, scope);
  });
}

function isThreadLead(session) {
  return !session.parentSessionId && (!session.agentType || session.agentType === 'main');
}

function foldSessionOverlays(sessions, now = Date.now(), activeThresholdMs = undefined) {
  // Residents can outlive a push or change tier between provider scans.
  return foldLiveOverlays(enrichThreadLeads(sessions), now, activeThresholdMs);
}

function foldLiveOverlays(sessions, now, activeThresholdMs) {
  hookOverlay.prune(now);
  const hookFolded = sessions.map((normalized) => {
    const overlay = latestSessionHook(normalized, now);
    if (normalized.signalSource === 'registry' && overlay?.eventAt < normalized.signalObservedAt) {
      // The registry dates the lifecycle. A hook can still describe the pending call.
      if (normalized.sessionEndedAt || normalized.turnState === 'awaiting_input' || overlay.turnState !== 'tool_pending'
        || overlay.sessionEndedAt || Math.max(normalized.turnStartedAt, normalized.pendingSince) > overlay.eventAt
        || (normalized.pendingTool && overlay.pendingTool && normalized.pendingTool !== overlay.pendingTool)
        || (!(normalized.waitReason && overlay.waitReason) && now - overlay.lastHookAt >= HOOK_MERGE_WINDOW_MS)) return normalized;
      const { promptDetail } = overlay;
      const pendingTool = normalized.pendingTool ?? overlay.pendingTool;
      const wrapper = pendingTool === 'REPL' || pendingTool === 'Poll';
      return {
        ...normalized,
        pendingTool,
        pendingSince: normalized.pendingSince ?? overlay.pendingSince,
        ...(promptDetail ? { promptDetail } : {}),
        lastTool: (!wrapper && overlay.pendingTool) || normalized.lastTool || null,
        lastToolInput: (!wrapper && promptDetail) || normalized.lastToolInput || null,
      };
    }
    return mergeOverlay(normalized, overlay, now);
  });
  const folded = foldHobotnicaPush(hookFolded, now, { normalizeSession, activeThresholdMs });
  return folded === hookFolded
    ? folded.sort((a, b) => (Number(b.lastActivity) || 0) - (Number(a.lastActivity) || 0))
    : folded;
}

// A pending provider refresh must not hide newer hooks on a stale REST read.
// This fold leaves provider dirtiness, observation timestamps and TTLs intact.
function getCachedSessionsWithOverlays(activeThresholdMs) {
  if (_sessionListCache.normalizedThreshold !== activeThresholdMs
    || !_sessionListCache.normalizedSessions) return null;
  return foldSessionOverlays(_sessionListCache.normalizedSessions, Date.now(), activeThresholdMs);
}

/**
 * Collect sessions from all active adapters
 */
function getAllSessions(activeThresholdMs, { force = false, overlayOnly = false } = {}) {
  const now = Date.now();
  if (force) resetT3ColdBusyBackoff();
  if (overlayOnly && !force
    && _sessionListCache.threshold === activeThresholdMs
    && _sessionListCache.normalizedSessions
    && _dirtySessionProviders.size === 0
    && !_gitEnrichmentDirty) {
    // Overlay reception is not a provider observation: retain the original
    // freshness and scan timestamp, even after the normal list TTL expires.
    _sessionListCache.sessions = getCachedSessionsWithOverlays(activeThresholdMs);
    return _sessionListCache.sessions;
  }
  // Scan dirty and expired providers only. The others keep their cached rows,
  // merged below in the original adapter order. A forced, first or globally
  // invalidated collection scans every adapter.
  const listReusable = !force && _sessionListCache.threshold === activeThresholdMs;
  const ttlMs = providerScanTtlMs();
  const adaptersToScan = listReusable
    ? adapters.filter(({ provider }) => _dirtySessionProviders.has(provider) || providerScanExpired(provider, now, ttlMs))
    : adapters;
  if (listReusable && adaptersToScan.length === 0 && !_gitEnrichmentDirty) return _sessionListCache.sessions;

  const scanProvider = (adapter) => {
    const previous = _sessionsByProvider.get(adapter.provider) || [];
    const lastScanStartedAt = Date.now();
    const retainOnProviderFailure = (errorCode) => {
      const stale = retainStaleSessions(previous, now);
      _sessionsByProvider.set(adapter.provider, stale);
      recordProviderFailure(adapter, errorCode, { sessions: stale.length, lastScanStartedAt });
    };
    let available, availabilityFailures;
    try {
      ({ available, availabilityFailures } = checkAvailability(adapter));
    } catch (err) {
      retainOnProviderFailure(boundedErrorCode(err, 'ADAPTER_AVAILABILITY_FAILED'));
      console.error(`[${adapter.name}] Failed to check availability:`, err.message);
      return;
    }
    if (!available) {
      updateProviderHealth(adapter, { lastScanStartedAt });
      recordProviderUnavailable(adapter);
      _sessionsByProvider.set(adapter.provider, []);
      return;
    }
    try {
      const { value: sessions, failedPaths, providerError } = observeReads(() => adapter.getActiveSessions(activeThresholdMs));
      for (const [file, code] of availabilityFailures) {
        if (!failedPaths.has(file)) failedPaths.set(file, code);
      }
      if (providerError) {
        retainOnProviderFailure(boundedErrorCode({ code: providerError }, 'ADAPTER_READ_FAILED'));
        return;
      }
      if (!Array.isArray(sessions)) {
        retainOnProviderFailure('INVALID_SESSION_RESULT');
        return;
      }
      const previousById = new Map(previous.map(session => [session.sessionId, session]));
      const observed = [];
      for (const session of sessions) {
        const files = sessionReadPaths.get(session);
        if (sessionReadError(failedPaths, files)) continue;
        const prior = previousById.get(session.sessionId);
        // Optional metadata may leave a usable fallback. Prefer the full row while it can still be retained.
        if (prior && sessionReadError(failedPaths, _sessionObservations.get(prior)?.files)) {
          const [stale] = retainStaleSessions([prior], now);
          if (stale) {
            observed.push(stale);
            previousById.delete(session.sessionId);
            continue;
          }
        }
        const normalized = normalizeSession({ ...session, freshness: { state: 'fresh', observedAt: now, ageMs: 0 } }, { provider: adapter.provider });
        _sessionObservations.set(normalized, { files, at: now });
        observed.push(carryFreshness(prior, normalized));
        previousById.delete(normalized.sessionId);
      }
      if (failedPaths.size) {
        observed.push(...retainStaleSessions(
          [...previousById.values()].filter(session => sessionReadError(failedPaths, _sessionObservations.get(session)?.files)),
          now,
        ));
      }
      _sessionsByProvider.set(adapter.provider, observed);
      const errorCode = [...failedPaths.values()].find(code => code !== TORN_JSON);
      updateProviderHealth(adapter, {
        health: errorCode ? 'degraded' : observed.length > 0 ? 'healthy' : 'empty',
        sessions: observed.length,
        lastScanStartedAt,
        ...(errorCode ? {} : { lastSuccessAt: Date.now() }),
        errorCode: errorCode ? boundedErrorCode({ code: errorCode }, 'ADAPTER_READ_FAILED') : null,
        watchState: _providerHealth.get(adapter.provider)?.watchState === 'unavailable'
          ? 'pending'
          : _providerHealth.get(adapter.provider)?.watchState,
      });
    } catch (err) {
      retainOnProviderFailure(boundedErrorCode(err, 'ADAPTER_READ_FAILED'));
      console.error(`[${adapter.name}] Failed to fetch sessions:`, err.message);
    }
  };
  for (const adapter of adaptersToScan) {
    const startedAt = Date.now();
    scanProvider(adapter);
    const lastScannedAt = Date.now();
    _providerScans.set(adapter.provider, { lastScannedAt, durationMs: Math.max(0, lastScannedAt - startedAt) });
  }
  const allSessions = adapters.flatMap((adapter) => _sessionsByProvider.get(adapter.provider) || []);
  // Enrichment and overlay folding copy changed sessions. Provider cache entries stay read-only.
  const alreadyNormalized = new Set(allSessions);
  const sessionIds = new Set(allSessions.map((session) => session?.sessionId).filter(Boolean));
  const codexByNativeParent = new Map();
  for (const session of allSessions) {
    if (session?.provider === 'codex' && session.agentId && session.sessionId) {
      codexByNativeParent.set(`codex-${session.agentId}`, session.sessionId);
    }
  }
  const resolvedSessions = codexByNativeParent.size > 0
    ? allSessions.map((session) => {
      const parent = session?.parentSessionId;
      if (!parent || sessionIds.has(parent)) return session;
      const mapped = codexByNativeParent.get(parent);
      if (!mapped) return session;
      return {
        ...session,
        parentSessionId: mapped,
        ...(session.rootSessionId === parent ? { rootSessionId: mapped } : {}),
      };
    })
    : allSessions;
  const repositoryScanProjects = isGitEnrichmentDisabled() ? [] : getRepositoryScanProjects();
  // Attribute Git activity to the thread's checkout from the first cold scan.
  const leads = enrichThreadLeads(resolvedSessions.map(linkMcpSession));
  const normalizedSessions = inferUnpushedGitEventsForSessions(leads, {
    projects: repositoryScanProjects,
  }).map(session => alreadyNormalized.has(session) ? session : normalizeSession(session));
  const sessions = foldLiveOverlays(normalizedSessions, now, activeThresholdMs);

  _sessionListCache.threshold = activeThresholdMs;
  _sessionListCache.sessions = sessions;
  _sessionListCache.normalizedSessions = normalizedSessions;
  _sessionListCache.normalizedThreshold = activeThresholdMs;
  _dirtySessionProviders.clear();
  _gitEnrichmentDirty = false;
  return sessions;
}

/**
 * Fetch session details for a specific provider
 */
function getSessionDetailByProvider(provider, sessionId, project, { force = false } = {}) {
  const now = Date.now();
  if (force) resetT3ColdBusyBackoff();
  provider = normalizeProviderId(provider);
  const pushDetail = getHobotnicaDetail(provider, sessionId, project);
  if (pushDetail) {
    const { observedAt: rawObservedAt, ...rest } = pushDetail;
    const observedAt = Number.isFinite(Number(rawObservedAt)) ? Number(rawObservedAt) : now;
    const ageMs = Math.max(0, now - observedAt);
    const value = normalizeDetail(rest, { provider, sessionId, project });
    value.freshness = {
      state: ageMs >= PUSH_STALE_TTL_MS ? 'stale' : 'fresh',
      observedAt,
      ageMs,
    };
    return value;
  }
  const key = `${provider}::${sessionId}::${project || ''}`;
  const cached = _sessionDetailCache.get(key);

  if (!force && cached && !cached.dirty && (now - cached.at) < SESSION_DETAIL_CACHE_TTL_MS) {
    _sessionDetailCache.delete(key);
    _sessionDetailCache.set(key, cached);
    return { ...cached.value, freshness: { state: 'fresh', observedAt: cached.at, ageMs: now - cached.at } };
  }

  const adapter = ADAPTER_BY_PROVIDER[provider];
  if (!adapter || typeof adapter.getSessionDetail !== 'function') {
    return normalizeDetail({
      reason: SYNTHETIC_PROVIDERS.find((metadata) => metadata.provider === provider)?.detailReason || 'No adapter detail provider is registered.',
    }, { provider, sessionId, project });
  }

  try {
    const { value: detail, providerError, failedPaths } = observeReads(() => adapter.getSessionDetail(sessionId, project));
    if (providerError || failedPaths.size) {
      const session = _sessionsByProvider.get(provider)?.find(row => row.sessionId === sessionId);
      const files = _sessionObservations.get(session)?.files;
      const code = providerError || (files?.length ? sessionReadError(failedPaths, files) : failedPaths.values().next().value);
      if (code) throw Object.assign(new Error('Detail observation failed'), { code });
    }
    const value = normalizeDetail(detail, { provider, sessionId, project });
    value.freshness = { state: 'fresh', observedAt: now, ageMs: 0 };
    _sessionDetailCache.delete(key);
    _sessionDetailCache.set(key, { value, at: now });
    _trimSessionDetailCache();
    return value;
  } catch (err) {
    console.error(`[${adapter.name}] Failed to fetch session details:`, err.message);
    if (cached) cached.dirty = true;
    return cached && now - cached.at < DEGRADED_RETENTION_MS
      ? { ...cached.value, freshness: { state: 'stale', observedAt: cached.at, ageMs: now - cached.at } }
      : { ...normalizeDetail(null, { provider, sessionId, project }), freshness: { state: 'unavailable', observedAt: null, ageMs: null } };
  }
}

function getSessionDetailsBatch(items = [], { force = false } = {}) {
  const results = {};
  for (const item of items) {
    const provider = String(item?.provider || 'claude').toLowerCase();
    const sessionId = String(item?.sessionId || '');
    const project = String(item?.project || '');
    if (!sessionId) continue;
    const key = item.key || `${provider}::${sessionId}::${project}`;
    results[key] = getSessionDetailByProvider(provider, sessionId, project, { force });
  }
  return results;
}

function normalizeDirtyDescriptor(dirty, provider = null) {
  const value = dirty && typeof dirty === 'object' ? dirty : {};
  const providerValue = value.provider || provider;
  const normalizedProvider = providerValue
    ? normalizeProviderId(providerValue, '')
    : null;
  return {
    provider: normalizedProvider || null,
    path: value.path ? path.resolve(String(value.path)) : null,
    kind: DIRTY_KINDS.has(value.kind) ? value.kind : 'reconcile',
    reason: String(value.reason || 'cache-invalidation'),
    sessionId: value.sessionId ? String(value.sessionId) : null,
    project: value.project ? path.resolve(String(value.project)) : null,
  };
}

function invalidateSessionCaches({ details = true, provider = null, dirty = null } = {}) {
  const descriptor = normalizeDirtyDescriptor(dirty, provider);
  const normalizedProvider = descriptor.provider;
  const scopedProvider = normalizedProvider && ADAPTER_BY_PROVIDER[normalizedProvider]
    ? normalizedProvider
    : null;
  const isProviderScoped = !!scopedProvider && descriptor.kind !== 'reconcile';
  if (isProviderScoped) {
    _dirtySessionProviders.add(scopedProvider);
  } else if (descriptor.kind === 'git' && !normalizedProvider) {
    // Enrichment adds the repository state, so provider rows stay valid. Keep
    // them, their scan ages and any pending provider marks.
    _gitEnrichmentDirty = true;
  } else {
    _providerScans.clear();
    _sessionListCache.threshold = null;
    _sessionListCache.sessions = [];
    // A scheduled reconciliation can be in backoff. Keep its last snapshot
    // for stale REST and WebSocket hook folds until the provider scan runs.
    // A direct cache reset still discards that snapshot immediately.
    if (dirty?.kind !== 'reconcile' || !dirty.reason) {
      _sessionListCache.normalizedSessions = null;
      _sessionListCache.normalizedThreshold = null;
    }
    _dirtySessionProviders.clear();
  }

  if (descriptor.kind === 'git' && (descriptor.project || descriptor.path)) {
    invalidateGitStatusCaches({ project: descriptor.project || descriptor.path });
  }

  if (details) {
    if (descriptor.kind === 'git' && (descriptor.project || descriptor.path)) {
      const project = descriptor.project || descriptor.path;
      for (const key of _sessionDetailCache.keys()) {
        if (key.endsWith(`::${project}`)) _sessionDetailCache.get(key).dirty = true;
      }
    } else if (scopedProvider && descriptor.sessionId) {
      const prefix = `${scopedProvider}::${descriptor.sessionId}::`;
      for (const key of _sessionDetailCache.keys()) {
        if (key.startsWith(prefix)) _sessionDetailCache.get(key).dirty = true;
      }
    } else if (scopedProvider) {
      for (const key of _sessionDetailCache.keys()) {
        if (key.startsWith(`${scopedProvider}::`)) {
          _sessionDetailCache.get(key).dirty = true;
        }
      }
    } else if (descriptor.kind !== 'git') {
      for (const cached of _sessionDetailCache.values()) cached.dirty = true;
    }
  }

  const adaptersToInvalidate = isProviderScoped
    ? [ADAPTER_BY_PROVIDER[scopedProvider]]
    : (['discovery', 'metadata', 'reconcile'].includes(descriptor.kind) ? adapters : []);

  for (const adapter of adaptersToInvalidate) {
    try {
      if (typeof adapter.invalidateCachesForDirty === 'function') {
        adapter.invalidateCachesForDirty(descriptor);
      } else if (descriptor.kind !== 'transcript' && descriptor.kind !== 'git' && descriptor.kind !== 'teams') {
        adapter.invalidateCaches?.();
      }
    } catch {
      // Adapter-local cache invalidation is best effort.
    }
  }
}

// Hobotnica and T3 Code state databases have no `fs.watch` (see stateDbWatchPaths):
// this poll reports their changes, at the rate their readers can follow.
let _stateDbPollTimer = null;

function setAdapterDataReadyCallback(callback) {
  clearInterval(_stateDbPollTimer);
  _stateDbPollTimer = null;
  if (typeof callback === 'function') {
    pollStateDbChanges();
    _stateDbPollTimer = setInterval(() => {
      for (const { path: file, providers } of pollStateDbChanges()) {
        for (const provider of providers) {
          callback({ provider, path: file, kind: 'transcript', reason: `state-db:${path.basename(file)}` });
        }
      }
    }, T3_WAL_REQUERY_MS);
    _stateDbPollTimer.unref?.();
  }
  for (const adapter of adapters) {
    try {
      adapter.setDataReadyCallback?.(callback);
    } catch {
      // Optional adapter completion notifications are best effort.
    }
  }
}

function _trimSessionDetailCache() {
  trimCache(_sessionDetailCache, SESSION_DETAIL_MAX_CACHE);
}

/**
 * Collect watch paths from all active adapters
 */
function getAllWatchPaths({ sessions = [], activeThresholdMs = null } = {}) {
  const paths = [];
  for (const adapter of adapters) {
    let available = false;
    try {
      ({ available } = checkAvailability(adapter));
    } catch (err) {
      recordProviderFailure(adapter, boundedErrorCode(err, 'ADAPTER_AVAILABILITY_FAILED'), {
        watchState: 'failed',
      });
      continue;
    }
    if (!available) {
      recordProviderUnavailable(adapter);
      continue;
    }
    try {
      const providerSessions = sessions.filter((session) => session?.provider === adapter.provider);
      const watchPaths = adapter.getWatchPaths({
        sessions: providerSessions,
        activeThresholdMs,
      });
      paths.push(...watchPaths.filter((watchPath) => !watchPath.probeOnly).map((watchPath) => ({
        ...watchPath,
        provider: adapter.provider,
      })));
      updateProviderHealth(adapter, {
        watchState: watchPaths.length > 0 ? 'watching' : 'idle',
      });
    } catch (err) {
      recordProviderFailure(adapter, boundedErrorCode(err, 'ADAPTER_WATCH_FAILED'), {
        watchState: 'failed',
      });
    }
  }
  return paths;
}

/**
 * Active adapter list
 */
function getActiveProviders() {
  return getAdapterMetadata({ includeUnavailable: false })
    .filter((metadata) => !metadata.synthetic);
}

function getAdapterPerfStats() {
  const stats = {};
  for (const adapter of adapters) {
    if (typeof adapter.getPerfStats !== 'function') continue;
    try {
      stats[adapter.provider] = adapter.getPerfStats();
    } catch (err) {
      stats[adapter.provider] = {
        error: err?.message || 'Unable to collect adapter perf stats',
      };
    }
  }
  return stats;
}

module.exports = {
  adapters,
  getAdapterMetadata,
  getAllSessions,
  getCachedSessionsWithOverlays,
  foldSessionOverlays,
  getSessionDetailByProvider,
  getSessionDetailsBatch,
  getAllWatchPaths,
  getActiveProviders,
  getProviderHealth,
  getAdapterPerfStats,
  getGitEnrichmentPerfStats,
  getJsonlDiagnostics,
  isKnownSessionDetailProvider,
  invalidateSessionCaches,
  normalizeDirtyDescriptor,
  normalizeDetail,
  normalizeSession,
  orchestratedThreadState,
  setAdapterDataReadyCallback,
  _test: { hasGitHubRemote },
};
