// Transient lifecycle-hook overlay.
//
// Hooks complement provider transcripts; they never replace discovery and
// never write to disk. The registry owns one bounded, short-lived record per
// session and exposes normalized turn-state fields and explicit session ends.

const { hash } = require('node:crypto');
const { PROMPT_DETAIL_MAX_LENGTH, redactSecrets, truncatePromptDetail } = require('./lib/hookRedaction');

const MAX_HOOK_SESSIONS = 2048;
const HOOK_EXPIRY_MS = 30_000;
const HOOK_MERGE_WINDOW_MS = 10_000;
const HOOK_WAIT_RETENTION_MS = 30 * 60_000;

const KNOWN_PROVIDERS = new Set([
  'antigravity',
  'claude',
  'codex',
  'gemini',
  'grok',
  'kimi',
  'opencode',
  'omp',
]);

const APPROVAL_KINDS = new Set([
  'permissionrequest',
  'approvalrequested',
  // Claude Code Notification hooks can be scoped with the
  // `permission_prompt` matcher. The normalized body intentionally retains
  // only hook_event_name, so a received Notification is that scoped signal.
  'notification',
]);
const TOOL_START_KINDS = new Set(['pretooluse']);
const TOOL_END_KINDS = new Set(['posttooluse']);
const TURN_START_KINDS = new Set([
  'sessionstart',
  'userpromptsubmit',
  'subagentstart',
]);
const TURN_END_KINDS = new Set([
  'stop',
  'agentturncomplete',
  'subagentstop',
  'sessionend',
]);

function normalizedKind(value) {
  return String(value || '').toLowerCase().replace(/[^a-z0-9]+/g, '');
}

function normalizedProviderKind(value, provider) {
  const kind = normalizedKind(value);
  if (provider === 'gemini') {
    if (kind === 'beforetool') return 'pretooluse';
    if (kind === 'aftertool') return 'posttooluse';
    return kind;
  }
  if (provider === 'antigravity') {
    if (kind === 'preinvocation') return 'userpromptsubmit';
    if (kind === 'postinvocation') return 'posttooluse';
    return kind;
  }
  return kind;
}

function safeTimestamp(value, now) {
  let timestamp = null;
  if (typeof value === 'string' && value.trim()) {
    const numeric = Number(value);
    timestamp = Number.isFinite(numeric) ? numeric : Date.parse(value);
  } else if (value !== null && value !== undefined) {
    timestamp = Number(value);
  }
  if (!Number.isFinite(timestamp)) return now;
  if (timestamp > 0 && timestamp < 10_000_000_000) timestamp *= 1000;
  // Provider clocks are advisory. Reception time remains the freshness and
  // expiry authority so a future timestamp cannot pin an overlay forever.
  return Math.max(0, Math.min(timestamp, now + 5000));
}

function promptCandidate(input) {
  if (typeof input === 'string' || typeof input === 'number') return String(input);
  if (!input || typeof input !== 'object' || Array.isArray(input)) return '';
  // Commands and paths answer the operator's question without retaining file
  // contents, arbitrary permission payloads, or model prose.
  for (const key of ['command', 'CommandLine', 'file_path', 'Path', 'path', 'query', 'pattern', 'description']) {
    if (typeof input[key] === 'string' && input[key].trim()) return input[key];
  }
  return '';
}

function promptDetailFrom(input) {
  return truncatePromptDetail(promptCandidate(input));
}

// A question or plan review from a session nobody talks to directly is
// addressed to whoever launched it: a subagent asks its parent, and a headless
// run (`codex exec`) has no person attached. Neither waits on you, so the
// session reads as the work it still is. An approval stays: the host CLI shows
// a permission prompt to a person, whichever agent raised it.
function withoutLauncherWait(session) {
  if (session?.waitAudience === 'operator') return session;
  if (session?.waitAudience !== 'parent' && !session?.headless
    && !session?.parentSessionId && session?.agentType !== 'sub-agent') return session;
  if (session.waitReason !== 'question' && session.waitReason !== 'plan_review') return session;
  return { ...session, waitReason: null, openQuestion: null, awaitingSince: null };
}

function sessionAliases(session) {
  const prefix = `${session.provider}-`;
  return [session.sessionId, session.sourceSessionId, session.agentId,
    session.sessionId.startsWith(prefix) ? session.sessionId.slice(prefix.length) : session.sessionId].filter(Boolean);
}

function latestSessionHook(session, now) {
  if (!hookOverlay.size) return null;
  let latest = null;
  for (const id of new Set(sessionAliases(session))) {
    const overlay = hookOverlay.overlayFor(id, now, session.provider);
    if (overlay && (!latest || overlay.eventAt > latest.eventAt)) latest = overlay;
  }
  return latest;
}

function stateTimestamp(session = {}) {
  return Math.max(
    Number(session.pendingSince) || 0,
    Number(session.awaitingSince) || 0,
    Number(session.turnStartedAt) || 0,
    Number(session.lastActivity) || 0,
  );
}

function urgency(value = {}) {
  if (value.turnState === 'tool_pending' && value.waitReason) return 3;
  if (value.turnState === 'awaiting_input') return 2;
  if (value.turnState === 'tool_pending') return 1;
  if (value.turnState === 'working') return 0;
  return -1;
}

function hookExpiresAt(entry, ttl = HOOK_EXPIRY_MS) {
  return entry.lastHookAt + (entry.waitReason || entry.sessionEndedAt ? HOOK_WAIT_RETENTION_MS : ttl);
}

function isLiveWait(entry) {
  return Boolean(entry.waitReason) && !entry.sessionEndedAt;
}

function shouldMergeOverlay(session, overlay, now = Date.now()) {
  if (!overlay || now >= hookExpiresAt(overlay, HOOK_MERGE_WINDOW_MS)) return false;
  if (session?.provider && overlay.provider && session.provider !== overlay.provider) return false;
  if (Number(session?.sessionEndedAt) > overlay.eventAt) return false;
  // A recorded resolution newer than the hook closes the unanswered wait.
  if (!overlay.sessionEndedAt && session?.turnState === 'awaiting_input' && Number(session.awaitingSince) >= overlay.eventAt) return false;
  if (Math.max(Number(session?.turnStartedAt) || 0, Number(session?.pendingSince) || 0) > (overlay.sessionEndedAt || overlay.eventAt)) return false;
  // Session end is presence evidence, not turn urgency. Retain it while the
  // same recorded turn remains, so ordinary hook expiry cannot resurrect it.
  if (overlay.sessionEndedAt) return true;
  return urgency(overlay) > urgency(session)
    || overlay.lastHookAt >= stateTimestamp(session);
}

function mergeOverlay(session, overlay, now = Date.now()) {
  if (!shouldMergeOverlay(session, overlay, now)) return session;
  const promptDetail = overlay.promptDetail || null;
  const samePendingCall = overlay.pendingTool && overlay.pendingTool === session.pendingTool
    && overlay.pendingTool === session.lastTool && overlay.pendingSince != null
    && overlay.pendingSince === session.pendingSince;
  return {
    ...session,
    turnState: overlay.turnState,
    sessionEndedAt: overlay.sessionEndedAt || null,
    pendingTool: overlay.pendingTool,
    pendingSince: overlay.pendingSince,
    awaitingSince: overlay.awaitingSince ?? session.openQuestion?.since ?? null,
    waitReason: overlay.waitReason,
    // Non-blocking questions can coexist with unrelated tool calls.
    ...(overlay.turnState === 'awaiting_input' ? { openQuestion: null } : {}),
    promptDetail,
    signalSource: 'hook',
    signalCertainty: 'observed',
    signalObservedAt: overlay.eventAt,
    signalStale: now - overlay.lastHookAt >= HOOK_MERGE_WINDOW_MS,
    // These existing client fields carry the ephemeral detail through the
    // current Agent projection; /api/sessions still exposes promptDetail as F2.
    lastTool: overlay.pendingTool || session.lastTool || null,
    lastToolInput: promptDetail || (overlay.turnState !== 'tool_pending' || samePendingCall
      ? session.lastToolInput || null : null),
  };
}

class HookOverlay {
  constructor({ now = () => Date.now() } = {}) {
    this._entries = new Map();
    this._now = now;
  }

  ingest(event = {}) {
    const now = this._now();
    this.prune(now);
    const provider = String(event.provider || '').trim().toLowerCase();
    const sessionId = String(event.sessionId || '').trim();
    const kind = normalizedProviderKind(event.kind, provider);
    if (!KNOWN_PROVIDERS.has(provider)) {
      const error = new Error('unknown provider');
      error.code = 'UNKNOWN_PROVIDER';
      throw error;
    }
    if (!sessionId || sessionId.length > 512) {
      const error = new Error('invalid sessionId');
      error.code = 'INVALID_SESSION_ID';
      throw error;
    }
    if (![...APPROVAL_KINDS, ...TOOL_START_KINDS, ...TOOL_END_KINDS, ...TURN_START_KINDS, ...TURN_END_KINDS].includes(kind)) {
      const error = new Error('unknown hook event');
      error.code = 'UNKNOWN_HOOK_EVENT';
      throw error;
    }

    const key = `${provider}::${sessionId}`;
    const previous = this._entries.get(key) || null;
    const eventAt = safeTimestamp(event.ts, now);
    const safeTool = typeof event.tool === 'string'
      ? truncatePromptDetail(event.tool)?.slice(0, 128) || null
      : null;
    const input = promptDetailFrom(event.input);
    const childId = typeof event.agent_id === 'string' ? event.agent_id.trim() : '';
    const childApproval = previous?.fromSubagent && previous.waitReason === 'approval';
    // Claude's session-level permission reminder can omit the raising child.
    const reminder = kind === 'notification' && childApproval && !childId && !event.childRef && !safeTool && !input;
    const fromSubagent = provider === 'claude' && (event.fromSubagent === true || !!childId
      || kind === 'subagentstop' || kind === 'subagentstart' || !!reminder);
    const childRef = reminder ? previous.childRef : childId ? hash('sha256', sessionId + '\0' + childId)
      : typeof event.childRef === 'string' ? event.childRef.slice(0, 64) : null;
    const matchesPending = previous?.turnState === 'tool_pending'
      && previous.fromSubagent === fromSubagent && (!fromSubagent || previous.childRef === childRef)
      && (!safeTool || !previous.pendingTool || safeTool === previous.pendingTool)
      && (!input || !previous.promptDetail || input === previous.promptDetail);
    const sameCall = APPROVAL_KINDS.has(kind) && matchesPending;
    const tool = safeTool || (sameCall ? previous.pendingTool : null);
    const detail = input || (sameCall ? previous.promptDetail : null);
    let next;

    // Child completion resolves its own approval without ending the lead turn.
    if (fromSubagent && !APPROVAL_KINDS.has(kind)) {
      if (!childApproval || !matchesPending || !(TOOL_END_KINDS.has(kind) || TURN_END_KINDS.has(kind))) {
        return this.overlayFor(sessionId, now, provider) || { provider, sessionId };
      }
    } else if (childApproval && (TOOL_START_KINDS.has(kind) || TOOL_END_KINDS.has(kind))) {
      return this.overlayFor(sessionId, now, provider) || { provider, sessionId };
    }

    if (APPROVAL_KINDS.has(kind)) {
      const repeat = sameCall && previous.waitReason === 'approval';
      next = {
        turnState: 'tool_pending',
        pendingTool: tool,
        pendingSince: repeat ? previous.pendingSince : eventAt,
        awaitingSince: repeat ? previous.awaitingSince : eventAt,
        waitReason: 'approval',
        promptDetail: detail,
      };
    } else if (TOOL_START_KINDS.has(kind)) {
      next = {
        turnState: 'tool_pending',
        pendingTool: tool,
        pendingSince: eventAt,
        awaitingSince: null,
        waitReason: null,
        promptDetail: detail,
      };
    } else if (!fromSubagent && TURN_END_KINDS.has(kind)) {
      next = {
        turnState: 'awaiting_input',
        pendingTool: null,
        pendingSince: null,
        awaitingSince: eventAt,
        waitReason: null,
        promptDetail: null,
      };
    } else {
      next = {
        turnState: 'working',
        pendingTool: null,
        pendingSince: null,
        awaitingSince: null,
        waitReason: null,
        promptDetail: null,
      };
    }

    if (previous && eventAt < previous.eventAt) {
      return this.overlayFor(sessionId, now, provider);
    }

    const entry = {
      ...next,
      provider,
      fromSubagent,
      childRef,
      sessionEndedAt: kind === 'sessionend' ? eventAt
        : TURN_START_KINDS.has(kind) || TOOL_START_KINDS.has(kind) ? null
          : previous?.sessionEndedAt || null,
      sessionId,
      cwd: typeof event.cwd === 'string' ? event.cwd.slice(0, 4096) : '',
      eventAt,
      signalSource: 'hook',
      lastHookAt: now,
    };
    this._entries.delete(key);
    if (!this._makeRoom(entry)) return { provider, sessionId };
    this._entries.set(key, entry);
    return this.overlayFor(sessionId, now, provider);
  }

  // Expired entries are already pruned. Ended sessions go first, then the
  // oldest ordinary entry. A live wait yields only to another live wait, so a
  // registry full of waits declines an ordinary newcomer.
  _makeRoom(incoming) {
    if (this._entries.size < MAX_HOOK_SESSIONS) return true;
    let ordinary = null;
    let wait = null;
    // Map order is reception order: every ingest re-inserts its entry.
    for (const [key, entry] of this._entries) {
      if (entry.sessionEndedAt) return this._entries.delete(key);
      if (!isLiveWait(entry)) ordinary ??= key;
      else wait ??= key;
    }
    const victim = ordinary ?? (isLiveWait(incoming) ? wait : null);
    return victim !== null && this._entries.delete(victim);
  }

  overlayFor(sessionId, now = this._now(), provider = null) {
    const matches = provider ? [] : [...this._entries.values()].filter(entry => entry.sessionId === sessionId);
    if (!provider && matches.length !== 1) return null;
    const key = `${provider || matches[0].provider}::${sessionId}`;
    const entry = this._entries.get(key);
    if (!entry || this._pruneEntry(key, entry, now)) return null;
    return { ...entry };
  }

  _pruneEntry(key, entry, now) {
    if (now >= hookExpiresAt(entry)) return this._entries.delete(key);
    return false;
  }

  prune(now = this._now()) {
    for (const [key, entry] of this._entries) this._pruneEntry(key, entry, now);
  }

  maintain(now = this._now()) {
    let nextMergeAt = null;
    let nextExpiryAt = null;
    for (const [key, entry] of this._entries) {
      const expiresAt = hookExpiresAt(entry);
      if (expiresAt <= now) {
        this._entries.delete(key);
        continue;
      }
      const mergeAt = entry.lastHookAt + HOOK_MERGE_WINDOW_MS;
      if (mergeAt > now && (nextMergeAt === null || mergeAt < nextMergeAt)) nextMergeAt = mergeAt;
      if (nextExpiryAt === null || expiresAt < nextExpiryAt) nextExpiryAt = expiresAt;
    }
    return { nextMergeAt, nextExpiryAt };
  }

  nextMergeExpiryAt(now = this._now()) {
    let next = null;
    for (const entry of this._entries.values()) {
      const at = entry.lastHookAt + HOOK_MERGE_WINDOW_MS;
      if (at <= now) continue;
      if (next === null || at < next) next = at;
    }
    return next;
  }

  nextExpiryAt(now = this._now()) {
    let next = null;
    for (const entry of this._entries.values()) {
      const at = hookExpiresAt(entry);
      if (at <= now) continue;
      if (next === null || at < next) next = at;
    }
    return next;
  }

  get size() {
    return this._entries.size;
  }
}

const hookOverlay = new HookOverlay();

module.exports = {
  HOOK_WAIT_RETENTION_MS,
  HOOK_EXPIRY_MS,
  HOOK_MERGE_WINDOW_MS,
  HookOverlay,
  MAX_HOOK_SESSIONS,
  hookOverlay,
  sessionAliases,
  latestSessionHook,
  withoutLauncherWait,
  mergeOverlay,
  promptDetailFrom,
  redactSecrets,
  truncatePromptDetail,
};
