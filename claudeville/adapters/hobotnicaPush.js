// Transient in-memory push telemetry helper for Hobotnica (`hobotnica-telemetry.v1`).
//
// Helper-plus-fold architecture: this module is NOT a registered disk adapter.
// It stores instance-scoped push frames (snapshot chunks, deltas, heartbeats,
// clears), overlays live telemetry onto existing disk sessions by canonical ID
// without spawning duplicates, synthesizes diskless GLM (`zai-hbt-<id>`) and
// DeepSeek (`deepseek-hbt-<id>`) sessions, resolves cross-provider wave parent
// links, and serves bounded detail payloads for push-only sessions.

const path = require('path');
const { redactSecrets, truncatePromptDetail } = require('./lib/hookRedaction');
const {
  PUSH_DISK_PROVIDERS,
  PUSH_SUPPORTED_PROVIDERS,
  PUSH_SYNTHETIC_DEFAULT_MODEL,
  PUSH_SYNTHETIC_PROVIDERS,
  prefixSessionId,
} = require('./lib/providerIdentity');
const { canonicalizeWorkingSetPath, createDetailResponse } = require('./shared');
const { isGitEnrichmentDisabled, normalizeProjectPath, resolveRepoIdentity } = require('./gitEvents');
const { normalizePortraitMood } = require('../src/config/portraitMood.cjs');

const PROTOCOL_VERSION = 'hobotnica-telemetry.v1';
const PUSH_STALE_TTL_MS = 30_000;
const PUSH_DROP_TTL_MS = 60_000;
const DEFAULT_ACTIVE_THRESHOLD_MS = 2 * 60 * 1000;

const MAX_INSTANCES = 8;
const MAX_RETIRED_BOOTS_PER_INSTANCE = 32;
const MAX_ENTRIES_PER_INSTANCE = 2048;
const MAX_TOMBSTONES = 2048;
const TOMBSTONE_TTL_MS = 5 * 60_000;
const MAX_SNAPSHOT_CHUNKS = 32;
const MAX_PENDING_SNAPSHOTS_PER_INSTANCE = 4;
const MAX_WORKING_SET = 16;
const MAX_RECENT_TOOLS = 120;
const MAX_RECENT_MESSAGES = 50;
const MAX_PENDING_ACTIONS = 16;
const MAX_RAW_REDACT_LEN = 2048;
const MAX_FUTURE_SKEW_MS = 60_000;

const SUPPORTED_PROVIDERS = PUSH_SUPPORTED_PROVIDERS;
const DISK_BACKED_PROVIDERS = PUSH_DISK_PROVIDERS;
const SYNTHETIC_PUSH_PROVIDERS = PUSH_SYNTHETIC_PROVIDERS;
const SYNTHETIC_DEFAULT_MODEL = PUSH_SYNTHETIC_DEFAULT_MODEL;
const VALID_ENVELOPE_TYPES = new Set(['snapshot', 'delta', 'heartbeat', 'clear']);
const ACTIVE_PHASES = new Set([
  'starting',
  'working',
  'thinking',
  'tool_running',
  'tool_pending',
  'awaiting_approval',
  'awaiting_input_blocking',
]);
const DELEGATE_END_PHASES = new Set(['completed', 'failed', 'interrupted']);
const GLM_ZAI_HINT_RE = /(?:^|[^a-z0-9])(?:glm|zai)(?:$|[^a-z0-9])/i;
const DEEPSEEK_HINT_RE = /(?:^|[^a-z0-9])deepseek(?:$|[^a-z0-9])/i;

function safeStr(value) {
  return typeof value === 'string' ? value : '';
}

function boundStr(value, maxLen = 256) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  return trimmed.length <= maxLen ? trimmed : trimmed.slice(0, maxLen);
}

/** Hobotnica's Chief of Staff tier: `'project'`, `'global'`, or null. */
function normalizeChiefOfStaffScope(value) {
  const scope = safeStr(value).trim().toLowerCase();
  return scope === 'project' || scope === 'global' ? scope : null;
}

function safeFiniteNumber(value) {
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : null;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return null;
    const numeric = Number(trimmed);
    return Number.isFinite(numeric) ? numeric : null;
  }
  return null;
}

function clampTs(value, now, fallback = now) {
  const maxAllowed = Math.max(0, now + MAX_FUTURE_SKEW_MS);
  const numeric = safeFiniteNumber(value);
  if (numeric === null || numeric <= 0) {
    if (fallback === null) return null;
    return Math.max(0, Math.min(fallback, maxAllowed));
  }
  const ms = numeric < 10_000_000_000 ? numeric * 1000 : numeric;
  return Math.max(0, Math.min(ms, maxAllowed));
}

function safeTruncateDetail(value) {
  const sliced = safeStr(value).slice(0, MAX_RAW_REDACT_LEN);
  if (!sliced) return null;
  return truncatePromptDetail(sliced);
}

function safeRedactBoundStr(value, maxLen = 256) {
  const sliced = safeStr(value).slice(0, MAX_RAW_REDACT_LEN);
  if (!sliced) return null;
  const redacted = redactSecrets(sliced)
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!redacted) return null;
  return redacted.length <= maxLen ? redacted : redacted.slice(0, maxLen);
}

function isSyntheticPushProvider(provider) {
  return SYNTHETIC_PUSH_PROVIDERS.has(provider);
}

function syntheticCanonicalPrefix(provider) {
  return isSyntheticPushProvider(provider) ? `${provider}-hbt-` : null;
}

function isSyntheticPushSessionId(sessionId) {
  if (typeof sessionId !== 'string') return false;
  for (const provider of SYNTHETIC_PUSH_PROVIDERS) {
    if (sessionId.startsWith(`${provider}-hbt-`)) return true;
  }
  return false;
}

function resolveSyntheticModel(provider, model) {
  const normalized = boundStr(model, 128);
  if (!normalized || normalized.toLowerCase() === 'default') {
    return SYNTHETIC_DEFAULT_MODEL[provider] || normalized || provider;
  }
  return normalized;
}

function hasGlmZaiHint(model, instanceId) {
  return model.startsWith('glm')
    || GLM_ZAI_HINT_RE.test(model)
    || GLM_ZAI_HINT_RE.test(instanceId);
}

function hasDeepseekHint(model, instanceId) {
  return DEEPSEEK_HINT_RE.test(model)
    || DEEPSEEK_HINT_RE.test(instanceId);
}

function normalizeProvider(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const rawProvider = safeStr(raw.provider).trim().toLowerCase();
  const rawDriver = safeStr(raw.providerDriver).trim().toLowerCase();
  const driver = rawProvider || rawDriver;
  const model = safeStr(raw.model).trim().toLowerCase();
  const instanceId = safeStr(raw.providerInstanceId).trim().toLowerCase();

  if (
    driver === 'claude'
    || driver === 'claudeagent'
    || driver === 'claude-agent'
    || driver === 'claude_agent'
  ) {
    return 'claude';
  }
  if (driver === 'codex') return 'codex';
  if (driver === 'antigravity') return 'antigravity';
  if (
    driver === 'zai'
    || driver === 'glm'
    || driver.startsWith('acpregistry_glm')
    || GLM_ZAI_HINT_RE.test(driver)
  ) {
    return 'zai';
  }
  if (
    driver === 'deepseek'
    || driver === 'dsh'
    || driver.startsWith('acpregistry_deepseek')
    || DEEPSEEK_HINT_RE.test(driver)
  ) {
    return 'deepseek';
  }
  if (
    driver === 'acp'
    || driver === 'acp-registry'
    || driver === 'acpregistry'
    || driver === 'acp_registry'
  ) {
    if (rawDriver === 'zai' || rawDriver === 'glm' || hasGlmZaiHint(model, instanceId)) {
      return 'zai';
    }
    if (rawDriver === 'deepseek' || rawDriver === 'dsh' || hasDeepseekHint(model, instanceId)) {
      return 'deepseek';
    }
    return null;
  }
  if (!driver) {
    if (hasGlmZaiHint(model, instanceId)) return 'zai';
    if (hasDeepseekHint(model, instanceId)) return 'deepseek';
  }
  return SUPPORTED_PROVIDERS.has(driver) ? driver : null;
}

function normalizeWorkingSetOp(op) {
  const value = safeStr(op).trim().toLowerCase();
  if (value === 'write' || value === 'edit') return 'write';
  if (value === 'read' || value === 'search') return 'read';
  return null;
}

function canonicalizePushWorkingSetPath(rawPath, project) {
  return canonicalizeWorkingSetPath(rawPath, { project, pushed: true });
}

function normalizeWorkingSet(items, fallbackAt, now, project = null) {
  if (!Array.isArray(items) || items.length === 0) return [];
  const byPath = new Map();
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    const op = normalizeWorkingSetOp(item.op);
    if (!op) continue;
    const itemPath = canonicalizePushWorkingSetPath(item.path, project);
    if (!itemPath) continue;
    const at = clampTs(item.at, now, fallbackAt);
    const existing = byPath.get(itemPath);
    if (!existing || at > existing.at || (at === existing.at && op === 'write')) {
      byPath.set(itemPath, { path: itemPath, op, at, source: 'push' });
    }
  }
  return [...byPath.values()]
    .sort((a, b) => b.at - a.at)
    .slice(0, MAX_WORKING_SET);
}

// A transcript can infer a project from a file read in a different checkout.
// A thread's own path supersedes both that guess and any Git fields derived from it.
function withThreadProject(session, pathHint) {
  const project = normalizeProjectPath(pathHint);
  if (!project) return session;
  const changed = session.project !== project;
  if (!changed && (!Object.hasOwn(session, 'workdir') || session.workdir === project)) return session;
  const next = { ...session, project };
  if (Object.hasOwn(session, 'workdir')) next.workdir = project;
  if (Object.hasOwn(session, 'projectPath')) next.projectPath = project;
  if (changed) {
    const identity = isGitEnrichmentDisabled() ? null : resolveRepoIdentity(project);
    next.repoRoot = identity?.repoRoot ?? null;
    next.worktree = identity ? { ...identity.worktree } : null;
    if (Object.hasOwn(session, 'projectName')) next.projectName = path.basename(next.repoRoot || project);
  }
  return next;
}

function mergeWorkingSets(diskItems, pushItems, project = null) {
  const merged = new Map();
  for (const items of [diskItems, pushItems]) {
    for (const item of Array.isArray(items) ? items : []) {
      if (!item?.path) continue;
      const canonicalPath = canonicalizePushWorkingSetPath(item.path, project) || item.path;
      const normalizedItem = canonicalPath === item.path ? item : { ...item, path: canonicalPath };
      const existing = merged.get(canonicalPath);
      if (!existing) {
        merged.set(canonicalPath, normalizedItem);
        continue;
      }
      const itemAt = Number(normalizedItem.at) || 0;
      const existingAt = Number(existing.at) || 0;
      // Keep the operation, timestamp and source of a single observation.
      if (itemAt > existingAt || (itemAt === existingAt && normalizedItem.op === 'write')) {
        merged.set(canonicalPath, normalizedItem);
      }
    }
  }
  return [...merged.values()]
    .sort((a, b) => (Number(b.at) || 0) - (Number(a.at) || 0))
    .slice(0, MAX_WORKING_SET);
}

function normalizeTokenUsage(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const pick = (...keys) => {
    for (const key of keys) {
      const numeric = safeFiniteNumber(raw[key]);
      if (numeric !== null && numeric >= 0) return Math.trunc(numeric);
    }
    return null;
  };
  const input = pick('input', 'inputTokens', 'input_tokens', 'promptTokens', 'prompt_tokens');
  const output = pick('output', 'outputTokens', 'output_tokens', 'completionTokens', 'completion_tokens');
  const cacheRead = pick('cacheRead', 'cachedInputTokens', 'cached_input_tokens', 'cacheReadInputTokens', 'cache_read');
  const cacheCreate = pick('cacheCreate', 'cacheWrite', 'cache_write', 'cacheCreationInputTokens');
  const contextWindow = pick('contextWindow', 'context_window', 'contextTokens', 'context_tokens');
  if (input === null && output === null && cacheRead === null && cacheCreate === null) {
    return null;
  }
  return {
    availability: input !== null && output !== null ? 'observed' : 'partial',
    input: input ?? 0,
    output: output ?? 0,
    cacheRead: cacheRead ?? 0,
    cacheCreate: cacheCreate ?? 0,
    cacheWrite: cacheCreate ?? 0,
    totalInput: input ?? 0,
    totalOutput: output ?? 0,
    ...(contextWindow !== null ? { contextWindow } : {}),
  };
}

function hasObservedTokens(usage) {
  if (!usage || typeof usage !== 'object') return false;
  if (usage.availability === 'observed' || usage.availability === 'partial') {
    return (Number(usage.input) || 0) > 0
      || (Number(usage.output) || 0) > 0
      || (Number(usage.cacheRead) || 0) > 0
      || (Number(usage.cacheCreate) || 0) > 0;
  }
  return (Number(usage.input) || 0) > 0 || (Number(usage.output) || 0) > 0;
}

function normalizePlanProgress(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const total = safeFiniteNumber(raw.total);
  const done = safeFiniteNumber(raw.completed ?? raw.done);
  if (total === null || done === null || total < 0 || done < 0) return null;
  const normalizedTotal = Math.trunc(total);
  return {
    done: Math.min(normalizedTotal, Math.trunc(done)),
    total: normalizedTotal,
    source: 'exact',
  };
}

function normalizePendingActions(raw, now) {
  if (!Array.isArray(raw)) return [];
  const actions = [];
  for (const item of raw.slice(0, MAX_PENDING_ACTIONS)) {
    if (!item || typeof item !== 'object') continue;
    const audience = item.audience === 'operator' || item.audience === 'parent'
      ? item.audience
      : null;
    if (!audience) continue;
    const kind = boundStr(item.kind, 32) || 'approval';
    const summary = safeRedactBoundStr(item.summary, 240) || '';
    const awaitingSinceMs = clampTs(item.awaitingSinceMs, now, null);
    actions.push({ kind, audience, summary, awaitingSinceMs });
  }
  return actions;
}

// Raw, bounded text: `redactDetail` must run before any of it is served.
function normalizeRecentTools(raw, fallbackTs, now) {
  if (!Array.isArray(raw)) return null;
  return raw.slice(-MAX_RECENT_TOOLS).flatMap((item) => {
    if (!item || typeof item !== 'object') return [];
    const tool = boundStr(item.tool, 128) || boundStr(item.name, 128);
    if (!tool) return [];
    const rawDetail = safeStr(item.detail) || safeStr(item.summary) || safeStr(item.input);
    const entry = {
      tool,
      detail: rawDetail.slice(0, MAX_RAW_REDACT_LEN),
      ts: clampTs(item.ts ?? item.at ?? item.timestamp, now, fallbackTs),
    };
    const exitCode = safeFiniteNumber(item.toolExitCode ?? item.exitCode);
    if (exitCode !== null) {
      entry.toolExitCode = exitCode;
    }
    const rawStderr = safeStr(item.toolStderr) || safeStr(item.stderr);
    if (rawStderr) entry.toolStderr = rawStderr.slice(0, MAX_RAW_REDACT_LEN);
    return [entry];
  });
}

function normalizeRecentMessages(raw, fallbackTs, now) {
  if (!Array.isArray(raw)) return null;
  return raw.slice(-MAX_RECENT_MESSAGES).flatMap((item) => {
    if (!item || typeof item !== 'object') return [];
    const role = item.role === 'user' || item.role === 'assistant' || item.role === 'system'
      ? item.role
      : 'assistant';
    const rawContent = safeStr(item.content) || safeStr(item.text) || safeStr(item.message);
    if (!rawContent) return [];
    return [{
      role,
      content: rawContent.slice(0, MAX_RAW_REDACT_LEN),
      ts: clampTs(item.ts ?? item.at ?? item.timestamp, now, fallbackTs),
    }];
  });
}

// Every push repeats an agent's recent tools and messages, but only an open
// detail panel reads them. Ingest keeps bounded raw text private to the store;
// this is the only way out of it.
function redactDetail({ toolHistory, messages, updatedAtMs }) {
  return {
    toolHistory: toolHistory.map(({ toolStderr, ...item }) => {
      const stderr = toolStderr ? safeTruncateDetail(toolStderr) : null;
      return {
        ...item,
        detail: safeTruncateDetail(item.detail) || '',
        ...(stderr ? { toolStderr: stderr.slice(0, 200) } : {}),
      };
    }),
    messages: messages.flatMap((item) => {
      const content = safeRedactBoundStr(item.content, 1000);
      return content ? [{ ...item, content }] : [];
    }),
    updatedAtMs,
    redacted: true,
  };
}

function derivePushLifecycle(raw, origin, pendingActions, { updatedAtMs, turnActivityAtMs, completedAtMs, now }) {
  const phase = safeStr(raw.phase).trim().toLowerCase();
  const explicitAudience = raw.waitAudience === 'operator' || raw.waitAudience === 'parent'
    ? raw.waitAudience
    : null;
  const operatorAction = pendingActions.find(action => action.audience === 'operator') || null;
  const parentAction = pendingActions.find(action => action.audience === 'parent');
  const waitAudience = explicitAudience === 'operator' || operatorAction
    ? 'operator'
    : (explicitAudience === 'parent' || parentAction ? 'parent' : null);
  const explicitWaitAt = clampTs((operatorAction || parentAction)?.awaitingSinceMs ?? raw.awaitingSince, now, null);

  const activeToolName = boundStr(raw.activeToolName, 128);
  const explicitEndAt = clampTs(raw.sessionEndedAt, now, null);
  let sessionEndedAt = explicitEndAt;
  if (!sessionEndedAt) {
    if (phase === 'stopped') {
      sessionEndedAt = completedAtMs ?? updatedAtMs;
    } else if (origin === 'app_owned' && DELEGATE_END_PHASES.has(phase)) {
      // A root can finish a run while its delegates are still working.
      sessionEndedAt = completedAtMs;
    }
  }

  if (waitAudience === 'operator' && !sessionEndedAt) {
    let waitReason = 'approval';
    if (operatorAction?.kind === 'question' || raw.waitReason === 'question') {
      waitReason = 'question';
    } else if (operatorAction?.kind === 'plan_review' || raw.waitReason === 'plan_review') {
      waitReason = 'plan_review';
    }
    const rawDetail = safeStr(operatorAction?.summary)
      || safeStr(raw.promptDetail)
      || safeStr(raw.currentActivityLabel)
      || safeStr(raw.latestSnippet);
    const promptDetail = safeTruncateDetail(rawDetail);
    const waitSince = explicitWaitAt ?? turnActivityAtMs;
    const pendingTool = activeToolName
      || (waitReason === 'question' ? 'AskUserQuestion' : operatorAction?.kind === 'secret' ? 'SecretRequest' : 'Approval');
    return {
      phase: phase || 'awaiting_approval',
      turnState: 'tool_pending',
      waitAudience: 'operator',
      waitReason,
      promptDetail,
      pendingTool,
      pendingSince: waitSince,
      awaitingSince: waitSince,
      lifecycleAtMs: explicitWaitAt,
      apiError: null,
      sessionEndedAt: null,
    };
  }

  let turnState = 'unknown';
  if (phase === 'starting' || phase === 'working' || phase === 'thinking') {
    turnState = 'working';
  } else if (phase === 'tool_running' || phase === 'tool_pending') {
    turnState = 'tool_pending';
  } else if (phase === 'awaiting_approval' || phase === 'awaiting_input_blocking'
    || (waitAudience === 'parent' && !sessionEndedAt)) {
    // Parent-facing waits or non-operator pauses keep the villager working,
    // never ringing the operator Bell Lane.
    turnState = activeToolName ? 'tool_pending' : 'working';
  } else if (
    phase === 'completed'
    || phase === 'idle'
    || phase === 'stopped'
    || phase === 'failed'
    || phase === 'interrupted'
  ) {
    turnState = 'awaiting_input';
  } else if (['working', 'tool_pending', 'awaiting_input', 'unknown'].includes(safeStr(raw.turnState))) {
    turnState = raw.turnState;
  }

  const apiError = phase === 'failed'
    ? { kind: 'failed', status: null, at: completedAtMs || turnActivityAtMs }
    : null;

  return {
    phase: phase || 'unknown',
    turnState,
    waitAudience,
    waitReason: null,
    promptDetail: null,
    pendingTool: turnState === 'tool_pending' ? activeToolName : null,
    pendingSince: turnState === 'tool_pending' ? turnActivityAtMs : null,
    awaitingSince: turnState === 'awaiting_input' ? (completedAtMs || turnActivityAtMs) : null,
    // Display timestamps may fall back to the frame update. Only an explicit
    // lifecycle timestamp can resolve an existing prompt.
    lifecycleAtMs: explicitEndAt ?? (turnState === 'awaiting_input' ? completedAtMs ?? explicitWaitAt
      : waitAudience === 'parent' ? explicitWaitAt : null),
    apiError,
    sessionEndedAt,
  };
}

// Thread updates and heartbeats are not evidence that a pending prompt
// was answered. Keep the entire newer signal together, including provenance.
function overlayPushTurn(disk, entry) {
  const turnAt = entry.lastTurnActivityAtMs ?? entry.startedAtMs;
  const diskEnd = disk.sessionEndedAt || null;
  const resumed = diskEnd && turnAt > diskEnd
    && (entry.turnState === 'working' || entry.turnState === 'tool_pending');
  const protectedSignal = disk.signalSource === 'hook' || disk.waitReason || disk.openQuestion || disk.apiError;
  const observedAt = Math.max(disk.signalObservedAt ?? disk.lastActivity ?? 0, disk.awaitingSince || 0, disk.pendingSince || 0,
    disk.openQuestion?.since || 0, disk.apiError?.at || 0, disk.turnStartedAt || 0);
  const pushAt = entry.lifecycleAtMs ?? turnAt;
  const routedWait = disk.signalSource === 'hook' && entry.waitAudience && !entry.sessionEndedAt;
  if (entry.turnState === 'unknown' || (protectedSignal && !routedWait && !resumed && (!pushAt || pushAt <= observedAt))) return disk;

  const { promptDetail, ...base } = disk;
  const clearQuestion = entry.turnState === 'awaiting_input' || entry.waitAudience === 'parent'
    || entry.startedAtMs > disk.openQuestion?.since;
  // A generic failure or completion can describe the same failed request.
  // Keep its known HTTP status until work resumes or a new turn starts.
  const keepError = disk.apiError && entry.turnState !== 'working' && !(entry.startedAtMs > disk.apiError.at);
  return {
    ...base,
    turnState: entry.turnState,
    ...(clearQuestion ? { openQuestion: null } : {}),
    pendingTool: entry.pendingTool ?? (entry.turnState === 'tool_pending' ? disk.pendingTool : null),
    pendingSince: entry.pendingSince ?? (entry.turnState === 'tool_pending' ? disk.pendingSince : null),
    awaitingSince: entry.awaitingSince ?? (clearQuestion ? null : disk.openQuestion?.since ?? null),
    waitReason: entry.waitReason,
    waitAudience: entry.waitAudience,
    ...(entry.promptDetail ? { promptDetail: entry.promptDetail } : {}),
    apiError: keepError ? disk.apiError : entry.apiError,
    sessionEndedAt: entry.sessionEndedAt ?? (resumed ? null : diskEnd),
    lastActivity: entry.lastTurnActivityAtMs ?? Math.max(Number(disk.lastActivity) || 0, entry.updatedAtMs),
    lastTool: entry.pendingTool || entry.activeToolName || disk.lastTool || null,
    lastToolInput: entry.waitAudience
      ? entry.promptDetail
      : (disk.lastToolInput || entry.currentActivityLabel || null),
    signalSource: 'push',
    signalCertainty: 'observed',
    signalObservedAt: entry.updatedAtMs,
    signalStale: false,
  };
}

function codexRolloutCanonicalId(rolloutPath) {
  if (typeof rolloutPath !== 'string' || !rolloutPath.trim()) return null;
  const base = path.basename(rolloutPath.trim());
  const match = /^rollout-(.+)\.jsonl$/i.exec(base);
  return match ? `codex-${match[1]}` : null;
}

function sanitizeAgentEntry(raw, instanceId, now) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if (raw.origin === 'provider_native') return null;

  const provider = normalizeProvider(raw);
  if (!provider) return null;

  const owningThreadId = boundStr(raw.owningThreadId, 256)
    || boundStr(raw.threadId, 256)
    || boundStr(raw.key, 256);
  const childThreadId = boundStr(raw.childThreadId, 256);
  const parentThreadId = boundStr(raw.parentThreadId, 256);
  const subagentId = boundStr(raw.subagentId, 256);
  const key = boundStr(raw.key, 256) || childThreadId || owningThreadId || subagentId;
  if (!key) return null;

  const origin = raw.origin === 'root' || raw.origin === 'app_owned'
    ? raw.origin
    : (parentThreadId ? 'app_owned' : 'root');

  const resolvedOwningThreadId = owningThreadId || childThreadId || key;
  const agentThreadId = origin === 'root' ? resolvedOwningThreadId : (childThreadId || null);
  const updatedAtMs = clampTs(raw.updatedAtMs ?? raw.updatedAt, now, now);
  const maxAllowedTs = Math.max(0, now + MAX_FUTURE_SKEW_MS);
  const lastTurnActivityAtMs =
    typeof raw.lastTurnActivityAtMs === 'number' &&
    Number.isFinite(raw.lastTurnActivityAtMs) &&
    raw.lastTurnActivityAtMs > 0
      ? Math.min(raw.lastTurnActivityAtMs, maxAllowedTs)
      : null;
  const turnActivityAtMs = lastTurnActivityAtMs ?? updatedAtMs;
  const startedAtMs = clampTs(raw.startedAtMs ?? raw.startedAt, now, null);
  const completedAtMs = clampTs(raw.completedAtMs, now, null);
  const pendingActions = normalizePendingActions(raw.pendingActions, now);
  const lifecycle = derivePushLifecycle(raw, origin, pendingActions, { updatedAtMs, turnActivityAtMs, completedAtMs, now });

  const recentTools = normalizeRecentTools(raw.recentTools, turnActivityAtMs, now);
  const recentMessages = normalizeRecentMessages(raw.recentMessages, turnActivityAtMs, now);
  const hasDetailFields = recentTools !== null || recentMessages !== null;

  const cwd = boundStr(raw.cwd, 512);
  const entry = {
    instanceId,
    key,
    subagentId,
    owningThreadId: resolvedOwningThreadId,
    parentThreadId,
    childThreadId,
    agentThreadId,
    origin,
    waveId: boundStr(raw.waveId, 128),
    teamName: boundStr(safeStr(raw.teamName).replace(/[\p{Cc}\p{Bidi_Control}]/gu, ''), 64),
    mood: normalizePortraitMood(raw.mood),
    chiefOfStaffScope: normalizeChiefOfStaffScope(raw.chiefOfStaffScope ?? raw.cosScope),
    supersedes: boundStr(raw.supersedes, 256),
    role: boundStr(raw.role, 120),
    title: boundStr(raw.title, 256),
    titleRenamed: raw.titleRenamed === true,
    provider,
    model: boundStr(raw.model, 128),
    nativeSessionId: boundStr(raw.nativeSessionId, 256),
    rolloutPath: boundStr(raw.rolloutPath, 512),
    cwd,
    projectName: boundStr(raw.projectName, 256),
    activeToolName: boundStr(raw.activeToolName, 128),
    currentActivityLabel: safeRedactBoundStr(raw.currentActivityLabel, 120),
    latestSnippet: safeRedactBoundStr(raw.latestSnippet, 140),
    workingSet: normalizeWorkingSet(raw.workingSet, turnActivityAtMs, now, cwd),
    planProgress: normalizePlanProgress(raw.planProgress),
    tokenUsage: normalizeTokenUsage(raw.tokenUsage),
    startedAtMs,
    updatedAtMs,
    lastTurnActivityAtMs,
    completedAtMs,
    receivedAt: now,
    ...lifecycle,
  };

  const detail = hasDetailFields
    ? {
      toolHistory: recentTools || [],
      messages: recentMessages || [],
      updatedAtMs,
    }
    : null;

  return { entry, detail };
}

function isLiveWait(entry) {
  return Boolean(entry.waitReason) && !entry.sessionEndedAt;
}

// Ended entries leave first, then ordinary ones, errors, and live waits last.
function retentionRank(entry) {
  if (entry.sessionEndedAt) return 0;
  if (isLiveWait(entry)) return 3;
  return entry.apiError ? 2 : 1;
}

function trimEntries(entries, details) {
  const excess = entries.size - MAX_ENTRIES_PER_INSTANCE;
  if (excess <= 0) return;
  const victims = [...entries.values()]
    .sort((a, b) => retentionRank(a) - retentionRank(b) || a.updatedAtMs - b.updatedAtMs)
    .slice(0, excess);
  for (const { key } of victims) {
    entries.delete(key);
    details.delete(key);
  }
}

// Identifies one alert, so a later frame repeating it is not a new transition.
// Display timestamps can follow every frame; use only explicit ones.
function alertSignature(entry) {
  if (isLiveWait(entry)) return JSON.stringify([entry.waitReason, entry.lifecycleAtMs, entry.promptDetail]);
  return entry.apiError ? JSON.stringify(['error', entry.apiError.kind, entry.completedAtMs]) : null;
}

function makeValidationError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

class HobotnicaPushStore {
  constructor({ now = () => Date.now() } = {}) {
    this._now = now;
    this._instances = new Map();
    this._canonicalByLookup = new Map();
    this._canonicalByNative = new Map();
    this._canonicalToEntryRef = new Map();
    this._diskMatchedCanonicals = new Set();
  }

  _getOrCreateInstance(instanceId, bootId, mode, now, { incomingHasLiveWait = false } = {}) {
    let instance = this._instances.get(instanceId);
    if (!instance) {
      let evictedWait = false;
      while (this._instances.size >= MAX_INSTANCES) {
        let oldestId = null;
        let oldestAt = Infinity;
        let oldestWaits = true;
        for (const [id, candidate] of this._instances) {
          const waits = now - candidate.lastSeenAt < PUSH_STALE_TTL_MS
            && [...candidate.entries.values()].some(isLiveWait);
          if (waits === oldestWaits ? candidate.lastSeenAt < oldestAt : oldestWaits) {
            oldestAt = candidate.lastSeenAt;
            oldestId = id;
            oldestWaits = waits;
          }
        }
        if (oldestId === null) break;
        if (oldestWaits && !incomingHasLiveWait) {
          return { instance: null, reset: false, revived: false, declined: true, evictedWait: false };
        }
        if (oldestWaits) evictedWait = true;
        this._invalidateInstanceIndexes(oldestId);
        this._instances.delete(oldestId);
      }
      instance = {
        instanceId,
        bootId,
        mode,
        lastSeq: null,
        retiredBootIds: new Set(),
        lastSeenAt: now,
        entries: new Map(),
        details: new Map(),
        pendingChunks: new Map(),
        supersededTombstones: new Map(),
        lastFoldCanonicals: new Map(),
      };
      this._instances.set(instanceId, instance);
      return { instance, reset: false, revived: false, declined: false, evictedWait };
    }

    const revived = now - instance.lastSeenAt >= PUSH_STALE_TTL_MS;
    let reset = false;
    if (instance.bootId !== bootId) {
      this._invalidateInstanceIndexes(instanceId);
      reset = instance.entries.size > 0;
      instance.retiredBootIds.add(instance.bootId);
      if (instance.retiredBootIds.size > MAX_RETIRED_BOOTS_PER_INSTANCE) {
        instance.retiredBootIds.delete(instance.retiredBootIds.values().next().value);
      }
      instance.bootId = bootId;
      instance.lastSeq = null;
      instance.entries.clear();
      instance.details.clear();
      instance.pendingChunks.clear();
      instance.supersededTombstones.clear();
      instance.lastFoldCanonicals.clear();
    }
    if (mode) instance.mode = mode;
    instance.lastSeenAt = now;
    return { instance, reset, revived };
  }

  _pruneTombstones(instance, now) {
    if (instance?.supersededTombstones?.size) {
      for (const [key, rec] of instance.supersededTombstones) {
        if (now - rec.recordedAt >= TOMBSTONE_TTL_MS) {
          instance.supersededTombstones.delete(key);
        }
      }
    }
    if (instance?.lastFoldCanonicals?.size) {
      for (const [key, rec] of instance.lastFoldCanonicals) {
        if (now - rec.recordedAt >= TOMBSTONE_TTL_MS) {
          instance.lastFoldCanonicals.delete(key);
        }
      }
    }
  }

  _recordTombstone(instance, key, canonicalId, now) {
    if (!instance || !key || !canonicalId) return;
    if (instance.supersededTombstones.has(key)) {
      instance.supersededTombstones.delete(key);
    }
    while (instance.supersededTombstones.size >= MAX_TOMBSTONES) {
      const oldestKey = instance.supersededTombstones.keys().next().value;
      if (oldestKey === undefined) break;
      instance.supersededTombstones.delete(oldestKey);
    }
    instance.supersededTombstones.set(key, { canonicalId, recordedAt: now });
  }

  _recordEntryTombstones(instance, entry, canonicalId, now) {
    if (!instance || !entry || !canonicalId) return;
    this._recordTombstone(instance, entry.key, canonicalId, now);
    if (entry.origin !== 'root') {
      if (entry.childThreadId) this._recordTombstone(instance, entry.childThreadId, canonicalId, now);
      if (entry.subagentId) this._recordTombstone(instance, entry.subagentId, canonicalId, now);
    } else if (entry.owningThreadId) {
      this._recordTombstone(instance, entry.owningThreadId, canonicalId, now);
    }
    if (entry.nativeSessionId) {
      this._recordTombstone(instance, entry.nativeSessionId, canonicalId, now);
    }
  }

  _recordLiveCanonicalAliases(map, entry, canonicalId, now) {
    if (!map || !entry || !canonicalId) return;
    const rec = { canonicalId, recordedAt: now };
    map.set(entry.key, rec);
    if (entry.origin !== 'root') {
      if (entry.childThreadId) map.set(entry.childThreadId, rec);
      if (entry.subagentId) map.set(entry.subagentId, rec);
    } else if (entry.owningThreadId) {
      map.set(entry.owningThreadId, rec);
    }
    if (entry.nativeSessionId) {
      map.set(entry.nativeSessionId, rec);
    }
  }

  _resolveEntryRemovalCanonical(instance, entryKey, entry, now) {
    const liveRec = instance?.lastFoldCanonicals?.get(entryKey);
    if (liveRec && (now - liveRec.recordedAt < TOMBSTONE_TTL_MS)) {
      return liveRec.canonicalId;
    }
    const existing = instance?.supersededTombstones?.get(entryKey);
    if (existing && (now - existing.recordedAt < TOMBSTONE_TTL_MS)) {
      return existing.canonicalId;
    }
    if (!entry) return null;
    if (isSyntheticPushProvider(entry.provider)) {
      return this._expectedDiskCanonicalId(entry) || this._syntheticCanonicalId(entry);
    }
    return this._expectedDiskCanonicalId(entry);
  }

  _syntheticCanonicalId(entry) {
    const prefix = syntheticCanonicalPrefix(entry?.provider);
    if (!prefix) return null;
    if (entry.origin === 'root') {
      return `${prefix}${entry.owningThreadId}`;
    }
    return `${prefix}${entry.childThreadId || entry.subagentId || entry.key}`;
  }

  _commitSnapshot(instance, items, now) {
    const entries = new Map();
    const details = new Map();
    for (const { entry, detail } of items) {
      entries.set(entry.key, entry);
      if (detail) details.set(entry.key, detail);
    }
    trimEntries(entries, details);
    for (const [oldKey, oldEntry] of instance.entries) {
      if (entries.has(oldKey)) continue;
      const canonicalId = this._resolveEntryRemovalCanonical(instance, oldKey, oldEntry, now);
      if (canonicalId) this._recordEntryTombstones(instance, oldEntry, canonicalId, now);
    }
    instance.entries = entries;
    instance.details = details;
    instance.pendingChunks.clear();
  }

  // A stale instance's alerts no longer reach the roster, so its revival
  // presents them again.
  _alerts(instanceId, now) {
    const alerts = new Map();
    const instance = this._instances.get(instanceId);
    if (!instance || now - instance.lastSeenAt >= PUSH_STALE_TTL_MS) return alerts;
    for (const [key, entry] of instance.entries) {
      const signature = alertSignature(entry);
      if (signature) alerts.set(key, signature);
    }
    return alerts;
  }

  // `urgent` marks a frame that raises, replaces or clears an operator wait or
  // an error. The server delivers it without the overlay coalescing window.
  ingest(envelope, nowOverride = null) {
    const now = nowOverride !== null ? nowOverride : this._now();
    const instanceId = boundStr(envelope?.instanceId, 128);
    const before = this._alerts(instanceId, now);
    const result = this._applyEnvelope(envelope, now);
    if (!result.changed) return result;
    const after = this._alerts(instanceId, now);
    const urgent = before.size !== after.size
      || [...after].some(([key, signature]) => before.get(key) !== signature);
    return urgent ? { ...result, urgent: true } : result;
  }

  _applyEnvelope(envelope, now) {
    if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope)) {
      throw makeValidationError('INVALID_ENVELOPE', 'invalid hobotnica telemetry envelope');
    }
    if (envelope.protocol !== PROTOCOL_VERSION) {
      throw makeValidationError('INVALID_PROTOCOL', 'unsupported telemetry protocol');
    }
    const type = boundStr(envelope.type, 32);
    if (!type || !VALID_ENVELOPE_TYPES.has(type)) {
      throw makeValidationError('INVALID_TYPE', 'invalid telemetry envelope type');
    }
    const instanceId = boundStr(envelope.instanceId, 128);
    if (!instanceId) {
      throw makeValidationError('INVALID_INSTANCE_ID', 'invalid instanceId');
    }
    const bootId = boundStr(envelope.bootId, 128);
    if (!bootId) {
      throw makeValidationError('INVALID_BOOT_ID', 'invalid bootId');
    }
    const { seq, chunkIndex = 0, totalChunks = 1 } = envelope;
    if (seq !== undefined && (!Number.isSafeInteger(seq) || seq < 0)) {
      throw makeValidationError('INVALID_SEQ', 'invalid seq');
    }
    const mode = envelope.mode === 'dev' || envelope.mode === 'prod' ? envelope.mode : 'dev';

    const snapshotId = boundStr(envelope.snapshotId, 128);

    // Validate before pruning, allocating or switching boots. Even a rejected
    // frame from a new instance must not evict a live roster.
    if (type === 'snapshot') {
      if (!Array.isArray(envelope.agents)) {
        throw makeValidationError('INVALID_SNAPSHOT', 'snapshot agents must be an array');
      }
      if (
        !Number.isInteger(totalChunks)
        || totalChunks < 1
        || totalChunks > MAX_SNAPSHOT_CHUNKS
        || !Number.isInteger(chunkIndex)
        || chunkIndex < 0
        || chunkIndex >= totalChunks
        || (totalChunks > 1 && !snapshotId)
      ) {
        throw makeValidationError('INVALID_SNAPSHOT_CHUNK', 'invalid snapshot chunk metadata');
      }
    } else if (type === 'delta') {
      const hasUpserts = envelope.upserts !== undefined;
      const hasRemoves = envelope.removes !== undefined;
      if (!hasUpserts && !hasRemoves) {
        throw makeValidationError('INVALID_DELTA', 'delta must include upserts or removes');
      }
      if (hasUpserts && !Array.isArray(envelope.upserts)) {
        throw makeValidationError('INVALID_DELTA', 'delta upserts must be an array');
      }
      if (hasRemoves && !Array.isArray(envelope.removes)) {
        throw makeValidationError('INVALID_DELTA', 'delta removes must be an array');
      }
    }

    this.prune(now);
    const current = this._instances.get(instanceId);
    const sameBoot = current?.bootId === bootId;
    const isChunk = type === 'snapshot' && totalChunks > 1;
    let pending = isChunk && sameBoot ? current.pendingChunks.get(snapshotId) : null;
    if (pending && pending.seq !== seq) pending = null;

    // A numbered frame owns its sequence. Only unseen parts of that same
    // snapshot may share it. Legacy unnumbered frames retain arrival order.
    const outOfOrder = sameBoot && seq !== undefined && current.lastSeq !== null
      && (seq < current.lastSeq || (seq === current.lastSeq && !pending));
    const invalidPart = pending && (pending.totalChunks !== totalChunks || pending.chunks.has(chunkIndex));
    if (current?.retiredBootIds.has(bootId) || outOfOrder || invalidPart) {
      return { accepted: true, changed: false, committed: false };
    }

    const sanitizeAgents = (rawList) => {
      const sanitized = [];
      for (const rawAgent of rawList || []) {
        let parsed = null;
        try {
          parsed = sanitizeAgentEntry(rawAgent, instanceId, now);
        } catch {
          continue;
        }
        if (parsed) sanitized.push(parsed);
      }
      return sanitized;
    };
    const sanitizedAgents = type === 'snapshot'
      ? sanitizeAgents(envelope.agents)
      : (type === 'delta' ? sanitizeAgents(envelope.upserts) : null);

    const incomingHasLiveWait = !current
      && Array.isArray(sanitizedAgents)
      && sanitizedAgents.some(({ entry }) => isLiveWait(entry));
    const { instance, reset, revived, declined, evictedWait } = this._getOrCreateInstance(
      instanceId, bootId, mode, now, { incomingHasLiveWait },
    );
    if (declined || !instance) {
      return { accepted: true, changed: false, committed: false };
    }
    if (seq !== undefined) instance.lastSeq = seq;

    if (type === 'heartbeat') {
      return { accepted: true, changed: reset || revived || Boolean(evictedWait), ...(evictedWait ? { urgent: true } : {}) };
    }

    if (type === 'clear') {
      const hadEntries = instance.entries.size > 0;
      this._invalidateInstanceIndexes(instanceId);
      instance.entries.clear();
      instance.details.clear();
      instance.pendingChunks.clear();
      instance.supersededTombstones.clear();
      instance.lastFoldCanonicals.clear();
      return { accepted: true, changed: reset || hadEntries };
    }

    if (type === 'snapshot') {
      const sanitized = sanitizedAgents;

      if (totalChunks === 1) {
        this._invalidateInstanceIndexes(instanceId);
        this._commitSnapshot(instance, sanitized, now);
        return { accepted: true, changed: true, committed: true };
      }

      if (!pending) {
        while (instance.pendingChunks.size >= MAX_PENDING_SNAPSHOTS_PER_INSTANCE) {
          const oldestSnap = instance.pendingChunks.keys().next().value;
          if (oldestSnap === undefined) break;
          instance.pendingChunks.delete(oldestSnap);
        }
        pending = { seq, totalChunks, chunks: new Map() };
        instance.pendingChunks.set(snapshotId, pending);
      }
      pending.chunks.set(chunkIndex, sanitized);

      if (pending.chunks.size < totalChunks) {
        return { accepted: true, changed: reset || revived, committed: false };
      }

      const assembled = [];
      for (let idx = 0; idx < totalChunks; idx++) {
        const part = pending.chunks.get(idx);
        if (part) assembled.push(...part);
      }
      this._invalidateInstanceIndexes(instanceId);
      this._commitSnapshot(instance, assembled, now);
      return { accepted: true, changed: true, committed: true };
    }

    // A partially assembled snapshot predates this delta. Its remaining
    // parts must never undo an upsert or removal, even without a sequence.
    instance.pendingChunks.clear();
    let changed = reset || revived;

    const recordRemovalTombstone = (entryKey, entry, aliasTarget = null) => {
      const canonicalId = this._resolveEntryRemovalCanonical(instance, entryKey, entry, now);
      if (!canonicalId) return;
      this._recordEntryTombstones(instance, entry, canonicalId, now);
      if (aliasTarget && aliasTarget !== entryKey) {
        this._recordTombstone(instance, aliasTarget, canonicalId, now);
      }
    };

    for (const rawKey of envelope.removes || []) {
      const target = boundStr(rawKey, 256);
      if (!target) continue;
      const directEntry = instance.entries.get(target);
      if (directEntry) {
        recordRemovalTombstone(target, directEntry, target);
        this._invalidateEntryRef(instanceId, target);
        instance.entries.delete(target);
        instance.details.delete(target);
        changed = true;
        continue;
      }
      for (const [entryKey, entry] of [...instance.entries]) {
        const matches = entry.childThreadId === target
          || (entry.origin === 'root' && entry.owningThreadId === target)
          || (entry.origin !== 'root' && entry.subagentId === target)
          || entry.agentThreadId === target;
        if (matches) {
          recordRemovalTombstone(entryKey, entry, target);
          this._invalidateEntryRef(instanceId, entryKey);
          instance.entries.delete(entryKey);
          instance.details.delete(entryKey);
          changed = true;
        }
      }
    }

    for (const parsed of sanitizedAgents) {
      if (instance.entries.has(parsed.entry.key)) {
        this._invalidateEntryRef(instanceId, parsed.entry.key);
      }
      instance.entries.set(parsed.entry.key, parsed.entry);
      if (parsed.detail) {
        instance.details.set(parsed.entry.key, parsed.detail);
      } else {
        instance.details.delete(parsed.entry.key);
      }
      changed = true;
    }
    trimEntries(instance.entries, instance.details);

    return { accepted: true, changed };
  }

  prune(now = this._now()) {
    let removed = false;
    for (const [instanceId, instance] of this._instances) {
      if (now - instance.lastSeenAt >= PUSH_DROP_TTL_MS) {
        this._invalidateInstanceIndexes(instanceId);
        this._instances.delete(instanceId);
        removed = true;
      } else {
        this._pruneTombstones(instance, now);
      }
    }
    if (this._instances.size === 0 && removed) this._clearFoldIndexes();
    return removed;
  }

  nextExpiryAt(now = this._now()) {
    let next = null;
    for (const instance of this._instances.values()) {
      const staleAt = instance.lastSeenAt + PUSH_STALE_TTL_MS;
      const dropAt = instance.lastSeenAt + PUSH_DROP_TTL_MS;
      if (staleAt > now && (next === null || staleAt < next)) next = staleAt;
      if (dropAt > now && (next === null || dropAt < next)) next = dropAt;
    }
    return next;
  }

  clear() {
    this._instances.clear();
    this._clearFoldIndexes();
  }

  _clearFoldIndexes() {
    this._canonicalByLookup.clear();
    this._canonicalByNative.clear();
    this._canonicalToEntryRef.clear();
    this._diskMatchedCanonicals.clear();
  }

  _invalidateEntryRef(instanceId, entryKey) {
    const staleCanonicals = new Set();
    for (const [canonicalId, ref] of this._canonicalToEntryRef) {
      if (ref.instanceId === instanceId && ref.entryKey === entryKey) {
        staleCanonicals.add(canonicalId);
        this._canonicalToEntryRef.delete(canonicalId);
        this._diskMatchedCanonicals.delete(canonicalId);
      }
    }
    if (!staleCanonicals.size) return;
    for (const [lookupKey, canonicalId] of this._canonicalByLookup) {
      if (staleCanonicals.has(canonicalId)) this._canonicalByLookup.delete(lookupKey);
    }
    for (const [nativeKey, canonicalId] of this._canonicalByNative) {
      if (staleCanonicals.has(canonicalId)) this._canonicalByNative.delete(nativeKey);
    }
  }

  _invalidateInstanceIndexes(instanceId) {
    const staleCanonicals = new Set();
    for (const [canonicalId, ref] of this._canonicalToEntryRef) {
      if (ref.instanceId === instanceId) {
        staleCanonicals.add(canonicalId);
        this._canonicalToEntryRef.delete(canonicalId);
        this._diskMatchedCanonicals.delete(canonicalId);
      }
    }
    if (!staleCanonicals.size) return;
    for (const [lookupKey, canonicalId] of this._canonicalByLookup) {
      if (staleCanonicals.has(canonicalId)) this._canonicalByLookup.delete(lookupKey);
    }
    for (const [nativeKey, canonicalId] of this._canonicalByNative) {
      if (staleCanonicals.has(canonicalId)) this._canonicalByNative.delete(nativeKey);
    }
  }

  get instanceCount() {
    return this._instances.size;
  }

  _buildDiskIndex(sessions) {
    const byProviderAlias = new Map();
    for (let i = 0; i < sessions.length; i++) {
      const session = sessions[i];
      if (!session?.sessionId || !session?.provider) continue;
      const provider = String(session.provider).toLowerCase();
      const prefix = `${provider}-`;
      const unprefixed = session.sessionId.startsWith(prefix)
        ? session.sessionId.slice(prefix.length)
        : session.sessionId;
      const aliases = [
        session.sessionId,
        session.sourceSessionId,
        session.agentId,
        unprefixed,
      ].filter(Boolean);
      for (const alias of aliases) {
        const str = String(alias);
        const lower = str.toLowerCase();
        byProviderAlias.set(`${provider}::${str}`, i);
        byProviderAlias.set(`${provider}::${lower}`, i);
      }
    }
    return { byProviderAlias };
  }

  _matchDiskSessionIndex(entry, diskIndex) {
    const candidates = [];
    if (entry.provider === 'codex' && entry.rolloutPath) {
      const rolloutId = codexRolloutCanonicalId(entry.rolloutPath);
      if (rolloutId) candidates.push(rolloutId);
    }
    if (entry.nativeSessionId) {
      candidates.push(entry.nativeSessionId);
      const prefixed = prefixSessionId(entry.provider, entry.nativeSessionId);
      if (prefixed && prefixed !== entry.nativeSessionId) candidates.push(prefixed);
    }
    for (const candidate of candidates) {
      const exact = diskIndex.byProviderAlias.get(`${entry.provider}::${candidate}`);
      if (exact !== undefined) return exact;
      const lower = diskIndex.byProviderAlias.get(`${entry.provider}::${candidate.toLowerCase()}`);
      if (lower !== undefined) return lower;
    }
    return -1;
  }

  _expectedDiskCanonicalId(entry) {
    if (entry.provider === 'codex' && entry.rolloutPath) {
      const rolloutId = codexRolloutCanonicalId(entry.rolloutPath);
      if (rolloutId) return rolloutId;
    }
    return prefixSessionId(entry.provider, entry.nativeSessionId);
  }

  _buildHobotnicaMeta(entry, { pushOnly = false, chiefOfStaffScope = entry.chiefOfStaffScope } = {}) {
    const isRoot = entry.origin === 'root';
    return {
      instanceId: entry.instanceId,
      threadId: entry.owningThreadId,
      childThreadId: isRoot ? null : (entry.childThreadId || null),
      subagentId: isRoot ? null : (entry.subagentId || null),
      parentThreadId: entry.parentThreadId || null,
      waveId: entry.waveId || null,
      pushOnly: Boolean(pushOnly),
      ...(chiefOfStaffScope ? { chiefOfStaffScope } : {}),
    };
  }

  fold(sessions, now = this._now(), { normalizeSession = null, activeThresholdMs = DEFAULT_ACTIVE_THRESHOLD_MS } = {}) {
    this.prune(now);
    // A post-residency fold can receive our own previous synthetic rows.
    // Rebuild them from live instances so they never masquerade as disk rows.
    const input = Array.isArray(sessions) ? sessions : [];
    const isDisk = row => !row?.hobotnica?.pushOnly && !isSyntheticPushSessionId(row?.sessionId);
    const instances = [...this._instances.values()];
    if (instances.every(instance => instance.entries.size === 0)) {
      // A final removal must retire its focus aliases even with no rows to fold.
      if (instances.length) {
        this._clearFoldIndexes();
        for (const instance of instances) instance.lastFoldCanonicals.clear();
      }
      return input.every(isDisk) ? input : input.filter(isDisk);
    }

    const out = input.filter(isDisk);
    const diskIndex = this._buildDiskIndex(out);

    const canonicalByInstanceKey = new Map();
    const canonicalByInstanceThread = new Map();
    const canonicalByInstanceSubagent = new Map();
    const canonicalByInstanceNative = new Map();
    const canonicalByNative = new Map();
    const canonicalByLookup = new Map();
    const canonicalToEntryRef = new Map();
    const diskMatchedCanonicals = new Set();
    const touchedRecords = [];
    const nextLiveByInstance = new Map();

    const registerLookup = (instanceId, entry, canonicalId) => {
      canonicalByInstanceKey.set(`${instanceId}::${entry.key}`, canonicalId);
      if (entry.agentThreadId) {
        canonicalByInstanceThread.set(`${instanceId}::${entry.agentThreadId}`, canonicalId);
        canonicalByLookup.set(`thread::${entry.agentThreadId}`, canonicalId);
      }
      if (entry.origin === 'root' && entry.owningThreadId) {
        canonicalByInstanceThread.set(`${instanceId}::${entry.owningThreadId}`, canonicalId);
        canonicalByLookup.set(`thread::${entry.owningThreadId}`, canonicalId);
      }
      if (entry.subagentId) {
        canonicalByInstanceSubagent.set(`${instanceId}::${entry.subagentId}`, canonicalId);
        canonicalByLookup.set(`subagent::${entry.subagentId}`, canonicalId);
        canonicalByLookup.set(`thread+subagent::${entry.owningThreadId}::${entry.subagentId}`, canonicalId);
        if (entry.childThreadId) {
          canonicalByLookup.set(`thread+subagent::${entry.childThreadId}::${entry.subagentId}`, canonicalId);
        }
      }
      canonicalByLookup.set(`key::${entry.key}`, canonicalId);
      if (entry.nativeSessionId) {
        canonicalByInstanceNative.set(`${instanceId}::${entry.provider}::${entry.nativeSessionId}`, canonicalId);
        canonicalByInstanceNative.set(`${instanceId}::${entry.provider}::${entry.nativeSessionId.toLowerCase()}`, canonicalId);
        canonicalByNative.set(`${entry.provider}::${entry.nativeSessionId}`, canonicalId);
        canonicalByNative.set(`${entry.provider}::${entry.nativeSessionId.toLowerCase()}`, canonicalId);
        canonicalByLookup.set(`native::${entry.nativeSessionId}`, canonicalId);
      }
      canonicalByLookup.set(`session::${canonicalId}`, canonicalId);
      canonicalToEntryRef.set(canonicalId, { instanceId, entryKey: entry.key });
      let liveMap = nextLiveByInstance.get(instanceId);
      if (!liveMap) {
        liveMap = new Map();
        nextLiveByInstance.set(instanceId, liveMap);
      }
      this._recordLiveCanonicalAliases(liveMap, entry, canonicalId, now);
    };

    const threshold = Number.isFinite(Number(activeThresholdMs)) && Number(activeThresholdMs) > 0
      ? Number(activeThresholdMs)
      : DEFAULT_ACTIVE_THRESHOLD_MS;

    // During an instance or disk handoff several frames can describe one
    // thread. Resolve its disk identity first, then use the freshest frame.
    const diskBySynthetic = new Map();
    const candidates = new Map();
    const fresher = ({ entry, stale }, prior) => {
      if (!prior) return true;
      if (prior.stale !== stale) return !stale;
      return entry.updatedAtMs > prior.entry.updatedAtMs
        || (entry.updatedAtMs === prior.entry.updatedAtMs && entry.receivedAt > prior.entry.receivedAt);
    };
    for (const instance of instances) {
      const stale = now - instance.lastSeenAt >= PUSH_STALE_TTL_MS;
      for (const entry of instance.entries.values()) {
        const syntheticId = this._syntheticCanonicalId(entry);
        const index = this._matchDiskSessionIndex(entry, diskIndex);
        const candidate = { entry, stale, syntheticId, index };
        candidates.set(entry, candidate);
        if (syntheticId && index >= 0 && fresher(candidate, diskBySynthetic.get(syntheticId))) {
          diskBySynthetic.set(syntheticId, candidate);
        }
      }
    }

    // Different thread keys can identify the same native session. Select
    // once per resolved row before any frame mutates that row.
    const winners = new Map();
    for (const candidate of candidates.values()) {
      const { syntheticId, index } = candidate;
      const matchedIdx = diskBySynthetic.get(syntheticId)?.index ?? index;
      const id = out[matchedIdx]?.sessionId || syntheticId;
      candidate.matchedIdx = matchedIdx;
      candidate.id = id;
      if (id && fresher(candidate, winners.get(id))) winners.set(id, candidate);
    }

    // Pass 1: match disk sessions or synthesize diskless push providers (`zai-hbt-*`, `deepseek-hbt-*`).
    for (const [instanceId, instance] of this._instances) {
      const ageMs = Math.max(0, now - instance.lastSeenAt);

      for (const entry of instance.entries.values()) {
        const { stale, syntheticId, matchedIdx, id } = candidates.get(entry);
        const isDelegate = Boolean(entry.parentThreadId) || entry.origin === 'app_owned';
        const diskBacked = DISK_BACKED_PROVIDERS.has(entry.provider);
        if (!diskBacked && !isSyntheticPushProvider(entry.provider)) continue;
        const winner = winners.get(id)?.entry;
        if (winner && winner !== entry) {
          registerLookup(instanceId, entry, id);
          canonicalToEntryRef.set(id, { instanceId: winner.instanceId, entryKey: winner.key });
          continue;
        }
        if (matchedIdx >= 0) {
          const disk = out[matchedIdx];
          const canonicalId = disk.sessionId;
          diskMatchedCanonicals.add(canonicalId);
          registerLookup(instanceId, entry, canonicalId);
          if (stale) continue;

          const resolvedProject = entry.cwd || disk.project || null;
          const pushRenamedTitle = entry.titleRenamed && entry.title ? entry.title : null;
          const resolvedAgentName = disk.userNamed
            ? (pushRenamedTitle || disk.agentName)
            : (pushRenamedTitle || disk.agentName || entry.title || entry.role || null);
          const resolvedName = disk.userNamed
            ? (pushRenamedTitle || disk.name || disk.agentName)
            : (pushRenamedTitle || disk.name || disk.agentName || entry.title || entry.role || null);
          // A frame that names no tier keeps the one the state database gave.
          const chiefOfStaffScope = entry.chiefOfStaffScope || disk.chiefOfStaffScope || null;
          const overlaid = {
            ...withThreadProject(overlayPushTurn(disk, entry), resolvedProject),
            workingSet: entry.workingSet.length > 0
              ? mergeWorkingSets(disk.workingSet, entry.workingSet, resolvedProject)
              : (Array.isArray(disk.workingSet) ? disk.workingSet : []),
            tokenUsage: hasObservedTokens(disk.tokenUsage)
              ? disk.tokenUsage
              : (entry.tokenUsage || disk.tokenUsage || null),
            taskProgress: disk.taskProgress || entry.planProgress || null,
            lastMessage: disk.lastMessage || entry.latestSnippet || null,
            agentName: resolvedAgentName,
            name: resolvedName,
            userNamed: disk.userNamed === true || Boolean(pushRenamedTitle),
            agentType: isDelegate ? 'sub-agent' : (disk.agentType || 'main'),
            subagentKind: isDelegate ? 'delegate' : (disk.subagentKind || null),
            teamName: entry.teamName,
            mood: entry.mood,
            waveId: entry.waveId || null,
            chiefOfStaffScope,
            hobotnica: this._buildHobotnicaMeta(entry, { pushOnly: false, chiefOfStaffScope }),
          };
          out[matchedIdx] = overlaid;
          touchedRecords.push({ instanceId, entry, canonicalId, outIndex: matchedIdx, isSynthetic: false });
          continue;
        }

        if (diskBacked) {
          // Hold unmatched disk providers for lineage and focus without
          // spawning a phantom villager before their transcript appears.
          const expectedId = this._expectedDiskCanonicalId(entry);
          if (expectedId) registerLookup(instanceId, entry, expectedId);
          continue;
        }

        // Diskless push synthesis (`zai-hbt-<id>` / `deepseek-hbt-<id>`).
        const canonicalId = syntheticId;
        if (!canonicalId) continue;
        const isActivePhase = ACTIVE_PHASES.has(entry.phase) && !entry.sessionEndedAt;
        const lastActivity = entry.lastTurnActivityAtMs ?? entry.updatedAtMs;
        const yourMove = !isDelegate && entry.turnState === 'awaiting_input' && !entry.sessionEndedAt && !entry.apiError;
        if (!isActivePhase && !yourMove && now - lastActivity > threshold) {
          continue;
        }

        const synthetic = {
          sessionId: canonicalId,
          provider: entry.provider,
          agentId: entry.nativeSessionId || entry.agentThreadId || entry.subagentId || entry.key,
          agentType: isDelegate ? 'sub-agent' : 'main',
          subagentKind: isDelegate ? 'delegate' : null,
          agentName: entry.title || entry.role || null,
          name: entry.title || entry.role || null,
          userNamed: Boolean(entry.titleRenamed && entry.title),
          project: entry.cwd || null,
          model: resolveSyntheticModel(entry.provider, entry.model),
          status: 'active',
          teamName: entry.teamName,
          mood: entry.mood,
          waveId: entry.waveId || null,
          chiefOfStaffScope: entry.chiefOfStaffScope || null,
          hobotnica: this._buildHobotnicaMeta(entry, { pushOnly: true }),
          lastActivity,
          lastTool: entry.pendingTool || entry.activeToolName || null,
          lastToolInput: (entry.waitReason && entry.promptDetail)
            ? entry.promptDetail
            : (entry.currentActivityLabel || null),
          lastMessage: entry.latestSnippet || null,
          turnState: entry.turnState,
          pendingTool: entry.pendingTool,
          pendingSince: entry.pendingSince,
          awaitingSince: entry.awaitingSince,
          turnStartedAt: entry.startedAtMs ?? entry.updatedAtMs,
          sessionEndedAt: entry.sessionEndedAt,
          waitReason: entry.waitReason,
          waitAudience: entry.waitAudience,
          ...(entry.promptDetail ? { promptDetail: entry.promptDetail } : {}),
          apiError: entry.apiError,
          workingSet: entry.workingSet,
          tokenUsage: entry.tokenUsage,
          taskProgress: entry.planProgress,
          signalSource: 'push',
          signalCertainty: 'observed',
          signalObservedAt: entry.updatedAtMs,
          signalStale: stale,
          freshness: {
            state: stale ? 'stale' : 'fresh',
            observedAt: instance.lastSeenAt,
            ageMs,
          },
        };
        const outIndex = out.length;
        out.push(synthetic);
        registerLookup(instanceId, entry, canonicalId);
        touchedRecords.push({ instanceId, entry, canonicalId, outIndex, isSynthetic: true });
      }
    }

    // Pass 2: resolve cross-provider `parentSessionId`, `rootSessionId`, and `supersedes`.
    const outIndexById = new Map();
    for (let i = 0; i < out.length; i++) {
      if (out[i]?.sessionId) outIndexById.set(out[i].sessionId, i);
    }

    const supersededIndices = new Set();
    for (const rec of touchedRecords) {
      const { instanceId, entry, canonicalId, outIndex } = rec;
      const session = out[outIndex];

      if (entry.parentThreadId) {
        const parentCanonical = canonicalByInstanceThread.get(`${instanceId}::${entry.parentThreadId}`)
          || canonicalByInstanceKey.get(`${instanceId}::${entry.parentThreadId}`)
          || (outIndexById.has(entry.parentThreadId) ? entry.parentThreadId : null);
        if (parentCanonical && parentCanonical !== canonicalId) {
          session.parentSessionId = parentCanonical;
        }
      }

      if (entry.supersedes) {
        const instance = this._instances.get(instanceId);
        const tombstone = instance?.supersededTombstones?.get(entry.supersedes);
        const validTombstone = tombstone && (now - tombstone.recordedAt < TOMBSTONE_TTL_MS)
          ? tombstone.canonicalId
          : null;
        const prevLive = instance?.lastFoldCanonicals?.get(entry.supersedes);
        const validPrevLive = prevLive && (now - prevLive.recordedAt < TOMBSTONE_TTL_MS)
          ? prevLive.canonicalId
          : null;
        const oldCanonical = canonicalByInstanceKey.get(`${instanceId}::${entry.supersedes}`)
          || canonicalByInstanceThread.get(`${instanceId}::${entry.supersedes}`)
          || canonicalByInstanceSubagent.get(`${instanceId}::${entry.supersedes}`)
          || canonicalByInstanceNative.get(`${instanceId}::${entry.provider}::${entry.supersedes}`)
          || canonicalByInstanceNative.get(`${instanceId}::${entry.provider}::${entry.supersedes.toLowerCase()}`)
          || validTombstone
          || validPrevLive
          || null;
        if (oldCanonical && oldCanonical !== canonicalId) {
          session.supersedes = oldCanonical;
          const oldIdx = outIndexById.get(oldCanonical);
          if (oldIdx !== undefined && oldIdx !== outIndex) {
            out[oldIdx] = {
              ...out[oldIdx],
              sessionEndedAt: entry.updatedAtMs || now,
            };
            supersededIndices.add(oldIdx);
          }
        }
      }
    }

    for (const [instanceId, instance] of this._instances) {
      instance.lastFoldCanonicals = nextLiveByInstance.get(instanceId) || new Map();
    }

    // Compute rootSessionId by walking parentSessionId chains (cycle-guarded).
    for (const rec of touchedRecords) {
      const session = out[rec.outIndex];
      if (!session.parentSessionId) continue;
      let cursor = session.parentSessionId;
      const visited = new Set([session.sessionId]);
      for (let depth = 0; depth < 8 && cursor; depth++) {
        if (visited.has(cursor)) break;
        visited.add(cursor);
        const parentIdx = outIndexById.get(cursor);
        if (parentIdx === undefined) break;
        const nextParent = out[parentIdx]?.parentSessionId;
        if (!nextParent || visited.has(nextParent)) break;
        cursor = nextParent;
      }
      session.rootSessionId = cursor || session.parentSessionId;
    }

    // Normalize all newly synthesized, overlaid, or superseded sessions so
    // spriteId, cost, workingSet, promptDetail, and waitAudience gates stay uniform.
    if (typeof normalizeSession === 'function') {
      const toNormalize = new Set(touchedRecords.map(rec => rec.outIndex));
      for (const idx of supersededIndices) toNormalize.add(idx);
      for (const idx of toNormalize) {
        const current = out[idx];
        const preservedFreshness = current.freshness;
        const normalized = normalizeSession(current, { provider: current.provider });
        if (preservedFreshness) normalized.freshness = preservedFreshness;
        out[idx] = normalized;
      }
    }

    this._canonicalByLookup = canonicalByLookup;
    this._canonicalByNative = canonicalByNative;
    this._canonicalToEntryRef = canonicalToEntryRef;
    this._diskMatchedCanonicals = diskMatchedCanonicals;

    return out.sort((a, b) => (Number(b.lastActivity) || 0) - (Number(a.lastActivity) || 0));
  }

  _resolveCanonicalMatch({ sessionId, agentId, nativeSessionId, threadId, subagentId, provider }, matchDirect = false) {
    this.prune();
    const fromIndex = (canonicalId) => {
      const ref = this._canonicalToEntryRef.get(canonicalId);
      const entry = ref ? this._instances.get(ref.instanceId)?.entries.get(ref.entryKey) || null : null;
      return { canonicalId, entry };
    };
    const directIds = [sessionId, agentId].filter(Boolean);

    if (threadId && subagentId) {
      const both = this._canonicalByLookup.get(`thread+subagent::${threadId}::${subagentId}`);
      if (both) return fromIndex(both);
    }
    if (subagentId) {
      const bySub = this._canonicalByLookup.get(`subagent::${subagentId}`);
      if (bySub) return fromIndex(bySub);
    }
    if (threadId) {
      const byThread = this._canonicalByLookup.get(`thread::${threadId}`)
        || this._canonicalByLookup.get(`key::${threadId}`);
      if (byThread) return fromIndex(byThread);
    }
    if (nativeSessionId) {
      if (provider) {
        const byProvNative = this._canonicalByNative.get(`${provider}::${nativeSessionId}`)
          || this._canonicalByNative.get(`${provider}::${nativeSessionId.toLowerCase()}`);
        if (byProvNative) return fromIndex(byProvNative);
      }
      const byNative = this._canonicalByLookup.get(`native::${nativeSessionId}`);
      if (byNative) return fromIndex(byNative);
    }
    for (const id of directIds) {
      const bySession = this._canonicalByLookup.get(`session::${id}`)
        || this._canonicalByLookup.get(`thread::${id}`)
        || this._canonicalByLookup.get(`native::${id}`);
      if (bySession) return fromIndex(bySession);
    }

    // Fallback scan over live store entries (handles focus before first fold).
    for (const instance of this._instances.values()) {
      for (const entry of instance.entries.values()) {
        const matchesPair = threadId && subagentId
          && (entry.owningThreadId === threadId || entry.childThreadId === threadId || entry.agentThreadId === threadId)
          && entry.subagentId === subagentId;
        const matchesSub = subagentId && !threadId && entry.subagentId === subagentId;
        const matchesThread = threadId && !subagentId
          && (entry.agentThreadId === threadId || entry.key === threadId || (entry.origin === 'root' && entry.owningThreadId === threadId));
        const matchesNative = nativeSessionId && entry.nativeSessionId
          && entry.nativeSessionId.toLowerCase() === nativeSessionId.toLowerCase()
          && (!provider || entry.provider === provider);
        const matchesIdentity = matchesPair || matchesSub || matchesThread || matchesNative;
        if (!matchesIdentity && (!matchDirect || directIds.length === 0)) continue;

        const expected = this._expectedDiskCanonicalId(entry);
        const synthetic = this._syntheticCanonicalId(entry);
        if (matchDirect && synthetic && directIds.includes(synthetic)) return { canonicalId: synthetic, entry };
        const matchesDirect = matchDirect && directIds.some(id => (
          id === entry.key || id === entry.agentThreadId || id === expected
          || (entry.nativeSessionId && (!provider || entry.provider === provider)
            && entry.nativeSessionId.toLowerCase() === id.toLowerCase())
        ));
        const canonicalId = expected || synthetic;
        if ((matchesIdentity || matchesDirect) && (canonicalId || matchDirect)) return { canonicalId, entry };
      }
    }

    return null;
  }

  // Portraits match direct IDs before the first fold and also use raw entry metadata.
  resolveCanonicalEntry(query = {}) {
    if (!query || typeof query !== 'object') return null;
    const rawProvider = boundStr(query.provider, 64);
    const provider = rawProvider
      ? (normalizeProvider({ provider: rawProvider }) || rawProvider.toLowerCase())
      : null;
    return this._resolveCanonicalMatch({
      sessionId: boundStr(query.sessionId),
      agentId: boundStr(query.agentId),
      nativeSessionId: boundStr(query.nativeSessionId),
      threadId: boundStr(query.threadId),
      subagentId: boundStr(query.subagentId),
      provider,
    }, true);
  }

  resolveCanonicalId(query = {}) {
    if (!query || typeof query !== 'object') return null;

    const sessionId = boundStr(query.sessionId);
    const nativeSessionId = boundStr(query.nativeSessionId);
    const threadId = boundStr(query.threadId);
    const subagentId = boundStr(query.subagentId);
    const provider = query.provider ? normalizeProvider({ provider: query.provider }) : null;

    const match = this._resolveCanonicalMatch({ sessionId, nativeSessionId, threadId, subagentId, provider });
    if (match) return match.canonicalId;

    if (nativeSessionId && provider) {
      const prefixed = prefixSessionId(provider, nativeSessionId);
      if (prefixed) return prefixed;
    }

    return sessionId || nativeSessionId || threadId || subagentId || null;
  }

  getDetail(provider, sessionId, project = '') {
    const now = this._now();
    this.prune(now);
    const id = boundStr(sessionId, 256);
    if (!id) return null;
    // Disk-backed sessions keep their full on-disk transcript details.
    if (this._diskMatchedCanonicals.has(id)) return null;

    let entryRef = this._canonicalToEntryRef.get(id) || null;
    const isSynthetic = isSyntheticPushSessionId(id);
    if (!entryRef && isSynthetic) {
      for (const [instanceId, instance] of this._instances) {
        for (const [entryKey, entry] of instance.entries) {
          if (isSyntheticPushProvider(entry.provider) && this._syntheticCanonicalId(entry) === id) {
            entryRef = { instanceId, entryKey };
            break;
          }
        }
        if (entryRef) break;
      }
    }
    if (!entryRef) return null;

    const instance = this._instances.get(entryRef.instanceId);
    if (!instance) return null;
    const entry = instance.entries.get(entryRef.entryKey);
    if (!entry) return null;
    if (provider && safeStr(provider).toLowerCase() !== entry.provider) return null;

    let detail = instance.details.get(entryRef.entryKey);
    if (!isSynthetic && !detail) return null;
    if (detail && !detail.redacted) {
      detail = redactDetail(detail);
      instance.details.set(entryRef.entryKey, detail);
    }

    return createDetailResponse({
      provider: entry.provider,
      sessionId: id,
      project: project || entry.cwd || '',
      toolHistory: detail ? detail.toolHistory.map(item => ({ ...item })) : [],
      messages: detail ? detail.messages.map(item => ({ ...item })) : [],
      tokenUsage: entry.tokenUsage ? { ...entry.tokenUsage } : null,
      agentName: entry.title || entry.role || undefined,
      observedAt: instance.lastSeenAt,
    });
  }
}

const hobotnicaPush = new HobotnicaPushStore();

function foldHobotnicaPush(sessions, now = Date.now(), options = {}) {
  return hobotnicaPush.fold(sessions, now, options);
}

function getHobotnicaDetail(provider, sessionId, project = '') {
  return hobotnicaPush.getDetail(provider, sessionId, project);
}

module.exports = {
  MAX_ENTRIES_PER_INSTANCE,
  PUSH_STALE_TTL_MS,
  PUSH_DROP_TTL_MS,
  HobotnicaPushStore,
  hobotnicaPush,
  foldHobotnicaPush,
  withThreadProject,
  getHobotnicaDetail,
  normalizeChiefOfStaffScope,
  normalizeProvider,
  isSyntheticPushProvider,
  isSyntheticPushSessionId,
  resolveSyntheticModel,
};
