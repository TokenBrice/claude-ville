const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const adapters = require('../adapters');
const {
  getAllSessions, getCachedSessionsWithOverlays, getAllWatchPaths, getActiveProviders, getProviderHealth,
  invalidateSessionCaches, normalizeDirtyDescriptor, orchestratedThreadState, normalizeSession,
} = adapters;
const { hookOverlay, mergeOverlay } = require('../adapters/hooks');
const { foldHobotnicaPush } = require('../adapters/hobotnicaPush');
const { pruneTailStates } = require('../adapters/shared');
const { compactGitEventsForWire, projectGitStateSignature } = require('../adapters/gitEvents');
const { SessionResidency } = require('../services/sessionResidency');
const { DEPARTED_GRACE_MS, detectCollisions } = require('../services/workingSet');
const usageQuota = require('../services/usageQuota');
const {
  buildFullFrame, createJsonPatch, DELTA_MAX_PATCH_OPS, DELTA_SNAPSHOT_INTERVAL_MS,
  digestBroadcastState, keyedBroadcastState, serializeDelta,
} = require('./broadcastState');
const { isContainedPath, sendApiPayload } = require('./httpStatic');

const realpathSync = fs.realpathSync.native || fs.realpathSync;
const STARTUP_STATS_WARNING_MS = 1500;
const WATCH_FALLBACK_SCAN_INTERVAL_MS = 2000;
const WATCH_FALLBACK_MAX_ENTRIES = 2000;
const WATCH_FALLBACK_MAX_DEPTH = 10;
const WATCH_FALLBACK_MAX_AGE_MS = 60_000;
const WATCH_DYNAMIC_CAP = Math.max(1, Math.min(2048, Number(process.env.CLAUDEVILLE_WATCH_DYNAMIC_CAP || 512) || 512));
const WATCH_ACTIVE_PROBE_CAP = Math.max(1, Math.min(4096, Number(process.env.CLAUDEVILLE_WATCH_PROBE_CAP || 1024) || 1024));
const WATCH_ZERO_CLIENT_GRACE_MS = Math.max(50, Number(process.env.CLAUDEVILLE_WATCH_ZERO_CLIENT_GRACE_MS || 15_000) || 15_000);
const WATCH_RECONCILIATION_INTERVAL_MS = 30_000;
// SV-2 — a tail window is stale once its transcript has been quiet for the
// active window plus this grace, so ended sessions leave the shared cache.
const TAIL_PRUNE_GRACE_MS = 10 * 60 * 1000;
const GIT_STATE_SCAN_INTERVAL_MS = 5000;
const GIT_STATE_MAX_PROJECTS = 40;
// Ordinary overlay broadcasts wait this long after the previous one completed.
// The window widens for a large roster or a slow previous broadcast. Urgent
// transitions (approvals, questions, errors) never wait for it.
const OVERLAY_COALESCE_MS = 250;
const OVERLAY_COALESCE_LOADED_MS = 750;
const OVERLAY_LOADED_SESSIONS = 150;
const OVERLAY_LOADED_BROADCAST_MS = 50;

const PROVIDER_HEALTH_STATES = new Set(['unavailable', 'empty', 'healthy', 'degraded']);
const PROVIDER_WATCH_STATES = new Set(['unavailable', 'pending', 'idle', 'watching', 'failed']);

function sanitizeErrorCode(value) {
  if (typeof value !== 'string' || !value) return null;
  const normalized = value
    .toUpperCase()
    .replace(/[^A-Z0-9_-]+/g, '_')
    .replace(/^_+|_+$/g, '');
  return normalized ? normalized.slice(0, 48) : null;
}

function serializeProviderHealth(records = []) {
  return records.map((record) => ({
    id: String(record?.id || 'unknown'),
    name: String(record?.name || record?.id || 'Unknown'),
    health: PROVIDER_HEALTH_STATES.has(record?.health) ? record.health : 'unavailable',
    sessions: Math.max(0, Number(record?.sessions) || 0),
    lastScanStartedAt: Number(record?.lastScanStartedAt) || null,
    lastSuccessAt: Number(record?.lastSuccessAt) || null,
    errorCode: sanitizeErrorCode(record?.errorCode),
    watchState: PROVIDER_WATCH_STATES.has(record?.watchState) ? record.watchState : 'unavailable',
    skippedLines: Math.max(0, Number(record?.skippedLines) || 0),
  }));
}

function buildProvidersPayload() {
  const providers = getActiveProviders();
  return {
    providers,
    count: providers.length,
    health: serializeProviderHealth(getProviderHealth()),
  };
}

/**
 * GET /api/providers
 * Active provider list and safe health summaries
 */
function handleGetProviders(req, res) {
  sendApiPayload(res, 'Failed to fetch providers', buildProvidersPayload, 'Unable to load provider information.');
}

const sameItems = (left, right) => left.length === right.length && left.every((item, index) => item === right[index]);

function sameWorkingSet(left, right) {
  if (left === right) return true;
  if (!left || !right || left.length !== right.length) return false;
  return left.every((item, index) => item?.path === right[index]?.path
    && item?.op === right[index]?.op && item?.at === right[index]?.at);
}

// Everything detectCollisions reads from a session. A row's clock counts only
// once it has ended, when it starts the departed grace.
function collisionInput(session) {
  const ended = Boolean(session.sessionEndedAt || session.departedAt
    || session.turnState === 'awaiting_input' || session.status === 'completed');
  return {
    workingSet: Array.isArray(session.workingSet) && session.workingSet.length ? session.workingSet : null,
    fields: [
      session.project ?? session.projectPath, session.worktree?.path, session.repoRoot,
      session.parentSessionId, session.rootSessionId, ended,
    ],
    clocks: ended
      ? [session.sessionEndedAt, session.departedAt, session.lastActivity, session.lastSessionActivity]
      : [],
  };
}

// Hooks and pushes rarely touch a working set, so an overlay tick usually has
// the collisions of the tick before it.
function createCollisionCache() {
  let inputs = null;
  let collisions = [];
  let computedAt = 0;
  let validUntil = 0;

  return function collisionsFor(sessions) {
    const now = Date.now();
    const next = new Map();
    let reusable = inputs !== null && now >= computedAt && now <= validUntil;
    for (const session of sessions) {
      const id = session.sessionId ?? session.id ?? session.agentId;
      const input = collisionInput(session);
      next.set(id, input);
      if (!reusable) continue;
      const previous = inputs.get(id);
      reusable = Boolean(previous)
        && sameItems(previous.fields, input.fields)
        && sameItems(previous.clocks, input.clocks)
        && sameWorkingSet(previous.workingSet, input.workingSet);
    }
    if (reusable && next.size === sessions.length && next.size === inputs.size) return collisions;

    collisions = detectCollisions(sessions, now);
    // Duplicate ids cannot be told apart by the lookup above.
    inputs = next.size === sessions.length ? next : null;
    computedAt = now;
    // An ended row leaves when its departed grace runs out, with no new input.
    validUntil = Infinity;
    for (const { clocks, workingSet } of next.values()) {
      if (!workingSet) continue;
      for (const at of clocks) {
        const graceEndsAt = Number(at) + DEPARTED_GRACE_MS;
        if (graceEndsAt >= now) validUntil = Math.min(validUntil, graceEndsAt);
      }
    }
    return collisions;
  };
}

function createWatchManager({
  SERVER_IDENTITY, claudeAdapter, getClientCount, isShuttingDown, wsBroadcast, wsSend,
  serverPerf, recordBroadcast, recordWatchFailureDetail, sampleLinuxWatcherCount,
  onSessionsCollected = () => {},
}) {
  const ACTIVE_THRESHOLD_MS = 2 * 60 * 1000; // 2 minutes
  // Sessions with unresolved tool calls are held past the active window so slow
  // work and prompts stay visible. Finished turns use the browser departure grace.
  const sessionResidency = new SessionResidency({
    registrySettled: session => claudeAdapter.registrySettled(session),
    threadState: orchestratedThreadState,
  });

  const collisionsFor = createCollisionCache();
  let hookOverlayBroadcastTimer = null;
  let hookOverlayDelayed = false;
  let lastOverlayBroadcastAt = -Infinity;
  let lastOverlayBroadcastMs = 0;
  const overlayReasons = new Set();
  let dynamicWatchRetireTimer = null;
  let watcherSchedulerTimer = null;
  const watchRetryTimers = new Map();
  // Only rosters without unique IDs need a digest for change detection.
  let lastUnkeyedSignature = null;
  // Cache invalidations bump the stamp so idle polls can skip the diff.
  let cacheStampCounter = 0;
  let lastBroadcastStamp = -1;
  let providerDataDirty = true;
  let providerSessionsDirty = true;
  let teamsDirty = true;
  let lastReconciliationAt = 0;
  // Delta broadcasting: canonical {sessions, teams, usage} state matching the
  // last frame sent to clients, plus a monotonic sequence number so delta
  // clients can detect a broken patch chain and ask for a resync.
  let broadcastSeq = 0;
  let lastBroadcastState = null;
  let lastBroadcastScan = { scanning: false, staleAt: null };
  let lastBroadcastKeyedState = null;
  let lastDeltaSnapshotAt = 0;
  let provisionalInitStaleAt = null;
  let sessionDirtyGeneration = 1;
  let sessionCollectionSnapshot = null;
  let sessionScanRunning = false;
  let sessionScanSchedulerRunning = false;
  let sessionScanTimer = null;
  let sessionSnapshotStaleAt = Date.now();
  let lastSessionScanDurationMs = 0;
  let nextSessionScanAt = 0;
  let pendingWatchPathRefresh = false;
  let pendingBroadcastReason = null;
  // The first client was served retained state: check for writes missed by the
  // watchers once its queued scan has run.
  let watchGapCheckPending = false;
  const activeProjectGitState = new Map();
  const lastCanonicalActiveProjects = new Set();
  const recentDirtyMarks = new Map();
  const activeWatchers = new Map();
  const recursiveWatchFallbacks = new Map();
  const watchProbeSignatures = new Map();
  let latestWatchDescriptors = [];
  let watchedSessionIds = new Set();
  let selectedWatchDescriptors = new Map();
  let activeProbeDescriptors = new Map();
  let dynamicWatchersEnabled = false;
  let lastGitStateScanAt = 0;
  const teamsCache = {
    at: 0,
    teams: [],
  };

  const BROADCAST_POLL_INTERVAL = 2000;
  const BROADCAST_DEBOUNCE_MS = 100;
  const SESSION_SCAN_BACKOFF_MIN_MS = 250;
  const SESSION_SCAN_BACKOFF_MAX_MS = 15_000;
  // SV-8 — the next transcript scan waits three times the last one, so
  // scanning never holds the main thread more than about 25 % of the time.
  // Hook overlays bypass it, as before.
  const SESSION_SCAN_BACKOFF_FACTOR = 3;
  const TEAMS_CACHE_TTL_MS = 5000;

  function safeCollect(label, fn, fallback = null, warnMs = STARTUP_STATS_WARNING_MS) {
    const start = Date.now();
    try {
      const value = fn();
      const elapsed = Date.now() - start;
      if (elapsed >= warnMs) {
        console.log(`[Perf] ${label} took ${elapsed}ms`);
      }
      return value;
    } catch (err) {
      console.error(`[${label}] ${err.message}`);
      return fallback;
    }
  }

  function printStartupStats() {
    // Startup must remain responsive while the browser loads its module graph.
    // Session discovery begins after an initial WebSocket snapshot has been sent.
    const watchPaths = safeCollect('getAllWatchPaths', () => getAllWatchPaths({
      sessions: sessionCollectionSnapshot?.live || [],
      activeThresholdMs: ACTIVE_THRESHOLD_MS,
    }), []);

    console.log('  Startup stats:');
    console.log(`    - Watch paths configured: ${watchPaths.length}`);
    console.log('');

    return watchPaths;
  }

  function normalizeServerDirtyDescriptor(value = 'watch', provider = null) {
    const input = value && typeof value === 'object'
      ? value
      : { reason: value, provider };
    return {
      ...normalizeDirtyDescriptor({ ...input, reason: input.reason || 'watch' }),
      // Overlay and watcher kinds are meaningful to the server before adapter invalidation.
      kind: input.kind || 'reconcile',
      ...(input.urgent === true && { urgent: true }),
    };
  }

  function dirtyDescriptorKey(dirty) {
    return [
      dirty.provider || '',
      dirty.kind || '',
      dirty.path || '',
      dirty.sessionId || '',
      dirty.project || '',
    ].join('|');
  }

  function markProviderDataDirty(value = 'watch', provider = null, { coalesce = true } = {}) {
    const dirty = normalizeServerDirtyDescriptor(value, provider);
    const now = Date.now();
    const dirtyKey = dirtyDescriptorKey(dirty);
    const previousMark = recentDirtyMarks.get(dirtyKey);
    if (
      coalesce
      && !dirty.urgent
      && previousMark
      && now - previousMark.at < BROADCAST_DEBOUNCE_MS
      // REST and portrait reads can consume a mark before the next broadcast.
      && !sessionScanRunning
      && previousMark.generation > (sessionCollectionSnapshot?.generation ?? 0)
      && lastBroadcastStamp < previousMark.stamp
    ) {
      serverPerf.dirtyMarksCoalesced++;
      return false;
    }

    if (sessionSnapshotStaleAt === null) sessionSnapshotStaleAt = now;
    sessionDirtyGeneration++;
    providerDataDirty = true;
    if (dirty.kind !== 'overlay') providerSessionsDirty = true;
    if (dirty.kind === 'teams'
      || (dirty.provider === 'claude' && ['discovery', 'metadata', 'reconcile'].includes(dirty.kind))
      || (!dirty.provider && dirty.kind === 'reconcile')) {
      teamsDirty = true;
    }
    cacheStampCounter++;
    recentDirtyMarks.delete(dirtyKey);
    recentDirtyMarks.set(dirtyKey, { at: now, stamp: cacheStampCounter, generation: sessionDirtyGeneration });
    while (recentDirtyMarks.size > 512) {
      const oldest = recentDirtyMarks.keys().next().value;
      if (oldest === undefined) break;
      recentDirtyMarks.delete(oldest);
    }
    serverPerf.dirtyMarks++;
    serverPerf.lastDirty = { ...dirty, at: now };
    if (dirty.kind !== 'overlay') invalidateSessionCaches({ provider: dirty.provider, dirty });
    else scheduleHookOverlayBroadcast(dirty.reason, dirty.urgent);
    if (process.env.DEBUG_WATCH) {
      const scope = dirty.provider ? ` provider=${dirty.provider}` : ' provider=all';
      console.log(`[Watch] dirty: ${dirty.reason} kind=${dirty.kind}${scope}`);
    }
    return true;
  }

  function updateCanonicalActiveProjects(sessions = []) {
    const projects = [];
    const seen = new Set();
    for (const session of sessions) {
      const project = session?.project;
      if (!project || seen.has(project)) continue;
      seen.add(project);
      projects.push(project);
      if (projects.length >= GIT_STATE_MAX_PROJECTS) break;
    }
    lastCanonicalActiveProjects.clear();
    projects.forEach((project) => lastCanonicalActiveProjects.add(project));
  }

  function sessionScanBackoffMs() {
    return Math.max(
      SESSION_SCAN_BACKOFF_MIN_MS,
      Math.min(SESSION_SCAN_BACKOFF_MAX_MS, Math.round(SESSION_SCAN_BACKOFF_FACTOR * lastSessionScanDurationMs)),
    );
  }

  function overlayCoalesceMs() {
    const loaded = (lastBroadcastState?.sessions.length ?? 0) >= OVERLAY_LOADED_SESSIONS
      || lastOverlayBroadcastMs > OVERLAY_LOADED_BROADCAST_MS;
    return loaded ? OVERLAY_COALESCE_LOADED_MS : OVERLAY_COALESCE_MS;
  }

  function scheduleHookOverlayBroadcast(reason, urgent = false) {
    if (isShuttingDown()) return;
    overlayReasons.add(reason);
    // Deliver the first change immediately, then at most once per window.
    // Raising or clearing an operator wait or error always advances a pending deadline.
    if (hookOverlayBroadcastTimer) {
      if (!urgent || !hookOverlayDelayed) return;
      clearTimeout(hookOverlayBroadcastTimer);
    }
    const elapsed = Date.now() - lastOverlayBroadcastAt;
    const delay = urgent || elapsed < 0 ? 0 : Math.max(0, overlayCoalesceMs() - elapsed);
    hookOverlayDelayed = delay > 0;
    hookOverlayBroadcastTimer = setTimeout(() => {
      hookOverlayBroadcastTimer = null;
      const reasons = [...overlayReasons].join(',');
      overlayReasons.clear();
      if (isShuttingDown()) return;
      const startedAt = Date.now();
      broadcastUpdate({ overlayOnly: true, reason: reasons });
      // Count the window from completion, or a slow broadcast would use up its own.
      lastOverlayBroadcastAt = Date.now();
      lastOverlayBroadcastMs = lastOverlayBroadcastAt - startedAt;
      // Hook delivery never consumes or postpones the pending transcript pass.
      if (providerSessionsDirty && getClientCount() > 0) {
        scheduleCoordinatedSessionWork({ broadcastReason: 'hook-transcript-follow-up' });
      }
    }, delay);
  }

  function scheduleCoordinatedSessionWork({ refreshWatchPaths: refresh = false, broadcastReason = null } = {}) {
    if (isShuttingDown()) return;
    if (refresh) pendingWatchPathRefresh = true;
    if (broadcastReason) pendingBroadcastReason = broadcastReason;
    // A REST-only reader will retry on demand if its scan was superseded.
    if (!pendingWatchPathRefresh && !pendingBroadcastReason) return;
    if (sessionScanTimer || sessionScanSchedulerRunning) return;
    const delay = providerSessionsDirty ? Math.max(0, nextSessionScanAt - Date.now()) : 0;
    sessionScanTimer = setTimeout(runCoordinatedSessionWork, delay);
  }

  function runCoordinatedSessionWork() {
    sessionScanTimer = null;
    if (isShuttingDown()) return;
    sessionScanSchedulerRunning = true;
    const refresh = pendingWatchPathRefresh;
    const reason = pendingBroadcastReason;
    pendingWatchPathRefresh = false;
    pendingBroadcastReason = null;

    try {
      const snapshot = collectSessionSnapshot({ reason: reason || 'watch-refresh', refreshingPaths: refresh });
      if (!snapshot || snapshot.generation !== sessionDirtyGeneration) {
        if (refresh) pendingWatchPathRefresh = true;
        if (reason) pendingBroadcastReason = reason;
        return;
      }
      if (refresh) refreshWatchPaths(null, { sessions: snapshot.live });
      if (reason && getClientCount() > 0) broadcastUpdate({ reason });
      if (watchGapCheckPending) {
        watchGapCheckPending = false;
        if (dynamicWatchersEnabled) closeInitialWatchGap();
      }
    } catch (err) {
      console.error('[Watch] Failed to coordinate session refresh:', err.message);
      if (refresh) pendingWatchPathRefresh = true;
      if (reason) pendingBroadcastReason = reason;
    } finally {
      sessionScanSchedulerRunning = false;
      if (pendingWatchPathRefresh || pendingBroadcastReason) {
        scheduleCoordinatedSessionWork();
      }
    }
  }

  function cachedLiveWithOverlays() {
    const cached = getCachedSessionsWithOverlays(ACTIVE_THRESHOLD_MS);
    if (cached) return cached;
    // Global invalidation can drop the normalized cache before a rescan.
    // Synthetic rows are regenerated by the fold and must not be input twice.
    if (!sessionCollectionSnapshot?.live || typeof adapters.foldSessionOverlays !== 'function') return null;
    const disk = sessionCollectionSnapshot.live.filter(row => !row.hobotnica?.pushOnly);
    return adapters.foldSessionOverlays(disk, Date.now(), ACTIVE_THRESHOLD_MS);
  }

  function sessionsDuringBackoff() {
    const cached = cachedLiveWithOverlays();
    if (cached) return mergeResidents(cached);
    // Older registries expose only the individual overlay stores.
    if (!sessionCollectionSnapshot) return null;
    return mergeResidents(sessionCollectionSnapshot.live, { refoldLive: true });
  }

  function commitResidentResolutions(rows) {
    // A second merge would count a resumption and renew lastLiveAt. Only
    // replace the lifecycle of an absent record, never its disk observation.
    for (const row of rows) {
      if (row.signalSource !== 'hook' && row.signalSource !== 'push') continue;
      const record = sessionResidency._residents.get(row.sessionId);
      if (!record?.absent) continue;
      const prior = record.session;
      const priorAt = prior.signalObservedAt ?? prior.pendingSince ?? prior.awaitingSince ?? prior.lastActivity ?? 0;
      if (!(row.signalObservedAt > priorAt)) continue;
      if (row.sessionEndedAt) {
        sessionResidency._residents.delete(row.sessionId);
      } else if (!row.waitReason && (prior.turnState !== row.turnState || prior.openQuestion || prior.waitReason)) {
        record.session = {
          ...prior,
          turnState: row.turnState,
          pendingTool: row.pendingTool,
          pendingSince: row.pendingSince,
          awaitingSince: row.awaitingSince,
          waitReason: null,
          waitAudience: row.waitAudience,
          openQuestion: null,
          promptDetail: row.promptDetail,
          signalSource: row.signalSource,
          signalObservedAt: row.signalObservedAt,
          signalStale: true,
        };
      }
    }
    return rows;
  }

  function mergeResidents(live, { refoldLive = false } = {}) {
    const now = Date.now();
    const merged = sessionResidency.merge(live, now);
    if (!refoldLive && merged.length === live.length) return merged;
    // Push folding rebuilds focus aliases and cross-provider links for the
    // entire roster. Regenerate synthetic rows once from the disk-backed set.
    const disk = merged.filter(row => !row.hobotnica?.pushOnly);
    if (typeof adapters.foldSessionOverlays === 'function') {
      return commitResidentResolutions(adapters.foldSessionOverlays(disk, now, ACTIVE_THRESHOLD_MS));
    }

    // Older registries expose the individual overlay stores only. A cache hit
    // already includes live hooks, leaving just the retained suffix to fold.
    const retained = refoldLive ? null : new Set(merged.slice(live.length));
    const hooked = disk.map(row => {
      if (retained && !retained.has(row)) return row;
      const prefix = row.provider + '-';
      const ids = [row.sessionId, row.sourceSessionId, row.agentId];
      if (row.sessionId.startsWith(prefix)) ids.push(row.sessionId.slice(prefix.length));
      const latest = ids.filter(Boolean).map(id => hookOverlay.overlayFor(id, now, row.provider))
        .filter(Boolean).sort((a, b) => b.eventAt - a.eventAt)[0];
      return mergeOverlay(row, latest, now);
    });
    const folded = foldHobotnicaPush(hooked, now, { normalizeSession, activeThresholdMs: ACTIVE_THRESHOLD_MS });
    return commitResidentResolutions(folded);
  }

  function collectSessionSnapshot({ force = false, reason = 'collection', refreshingPaths = false } = {}) {
    if (!providerSessionsDirty && sessionCollectionSnapshot?.generation === sessionDirtyGeneration) {
      return sessionCollectionSnapshot;
    }
    if (sessionScanRunning) {
      scheduleCoordinatedSessionWork({ broadcastReason: getClientCount() > 0 ? reason : null });
      return null;
    }
    const overlayOnly = !force && !providerSessionsDirty;
    if (!force && !overlayOnly && Date.now() < nextSessionScanAt) return null;

    const generation = sessionDirtyGeneration;
    const startedAt = Date.now();
    sessionScanRunning = true;
    try {
      const live = getAllSessions(ACTIVE_THRESHOLD_MS, { force, overlayOnly });
      updateCanonicalActiveProjects(live);
      const sessions = mergeResidents(live);
      const collisions = collisionsFor(sessions);
      const elapsed = Date.now() - startedAt;
      if (!overlayOnly) {
        lastSessionScanDurationMs = elapsed;
        onSessionsCollected(sessions);
      }
      sessionCollectionSnapshot = {
        generation,
        live,
        sessions,
        collisions,
        // Folding a hook does not renew the underlying provider observations.
        startedAt: overlayOnly ? sessionCollectionSnapshot.startedAt : startedAt,
        collectedAt: overlayOnly ? sessionCollectionSnapshot.collectedAt : Date.now(),
        elapsed,
        reason,
      };
      if (generation === sessionDirtyGeneration) {
        sessionSnapshotStaleAt = null;
        providerSessionsDirty = false;
      }
    } finally {
      sessionScanRunning = false;
      if (!overlayOnly) nextSessionScanAt = Date.now() + sessionScanBackoffMs();
    }

    if (generation !== sessionDirtyGeneration) {
      scheduleCoordinatedSessionWork({ broadcastReason: getClientCount() > 0 ? 'scan-follow-up' : null });
      return null;
    }
    // A directory append can resume a quiet transcript without a rename.
    // Ignore ordering and content changes when the active roster is unchanged.
    if (!overlayOnly && dynamicWatchersEnabled && !refreshingPaths) {
      const { live } = sessionCollectionSnapshot;
      if (live.length !== watchedSessionIds.size || live.some(row => !watchedSessionIds.has(row.sessionId))) {
        refreshWatchPaths(null, { sessions: live });
      }
    }
    return sessionCollectionSnapshot;
  }

  // Client-facing session collection. Discovery, canonical project tracking, and
  // watch topology all stay on the raw active window; only what reaches a browser
  // gets residents folded in, so holding an unresolved tool visible never widens
  // the watcher footprint.
  function collectSessionsForClients({ force = false, allowStale = false, reason = 'client' } = {}) {
    // Without sockets the scheduler skips active probes and collects only every 30 s.
    // Let the first reader after expiry invalidate once, respecting scan backoff.
    if (!providerSessionsDirty && getClientCount() === 0
      && Date.now() - sessionCollectionSnapshot.collectedAt >= WATCH_RECONCILIATION_INTERVAL_MS) {
      markProviderDataDirty({ kind: 'reconcile', reason: 'client-max-age' });
    }
    const snapshot = collectSessionSnapshot({ force, reason });
    if (snapshot) return { sessions: snapshot.sessions, collisions: snapshot.collisions };
    if (allowStale && sessionCollectionSnapshot) {
      // Keep the original observation intact so a temporary hook can expire.
      const sessions = sessionsDuringBackoff();
      return { sessions, collisions: collisionsFor(sessions) };
    }
    return { sessions: [], collisions: [] };
  }

  function getTeamsCached({ force = false } = {}) {
    if (!claudeAdapter) return [];
    const now = Date.now();
    if (!force && !teamsDirty && now - teamsCache.at < TEAMS_CACHE_TTL_MS) {
      return teamsCache.teams;
    }
    const teams = claudeAdapter.getTeams();
    teamsCache.at = now;
    teamsCache.teams = teams;
    if (teamsDirty) cacheStampCounter++;
    teamsDirty = false;
    return teams;
  }

  function getLiveSessionsForPortrait() {
    const snapshot = collectSessionSnapshot({ reason: 'portrait' });
    if (snapshot && Array.isArray(snapshot.sessions)) return snapshot.sessions;
    if (sessionCollectionSnapshot) return sessionsDuringBackoff();
    if (Array.isArray(lastBroadcastState?.sessions)) return lastBroadcastState.sessions;
    return [];
  }

  function getSessionScanStatus() {
    const scanning = sessionScanRunning
      || sessionCollectionSnapshot?.generation !== sessionDirtyGeneration;
    return { scanning, staleAt: scanning ? sessionSnapshotStaleAt : null };
  }

  function sendUpgradeSnapshot(socket, wasEmpty) {
    // A cold collection is already dirty. Even a recent REST or idle snapshot
    // may have missed writes while dynamic watchers were disabled.
    if (wasEmpty && (lastBroadcastState || sessionCollectionSnapshot)) {
      markProviderDataDirty({ kind: 'reconcile', reason: 'first-websocket-client' }, null, { coalesce: false });
    }
    sendInitialData(socket, { forceFresh: wasEmpty });
  }

  // A recovery frame joins the shared patch chain at its current sequence, so it
  // must be the canonical state exactly; it never refolds or collects.
  function buildRecoveryFrame() {
    // A queued init can report a pending scan before the next broadcast does.
    return buildFullFrame(lastBroadcastState, {
      server: SERVER_IDENTITY,
      seq: broadcastSeq,
      scanning: lastBroadcastScan.scanning || provisionalInitStaleAt !== null,
      staleAt: lastBroadcastScan.staleAt ?? provisionalInitStaleAt,
    });
  }

  function sendInitialData(socket, { scanning = null, staleAt = null, forceFresh = false } = {}) {
    try {
      // Serve the canonical delta baseline immediately whenever one exists, so a
      // connecting client never waits on a scan and every delta client shares the
      // same patch baseline. Two cases replace that baseline and advance the
      // sequence, without a transcript scan:
      //   - the first client after none, because the baseline stopped with the last
      //     while hooks, pushes and idle collections moved on; and
      //   - an explicit `resync`, where the client has lost its patch baseline and
      //     needs one that strictly supersedes the delta it failed on. Re-sending
      //     the current sequence would leave it unable to resume patching.
      // Both publish the last collected rows with current overlays folded in. If
      // a scan is pending the frame says so, and the scan runs on the ordinary
      // backed-off schedule and arrives as a delta on this sequence.
      // Only a server with no baseline collects inline, because its init frame is
      // the client's first full state and must carry real sessions/teams/usage.
      let state = lastBroadcastState;
      let seq = broadcastSeq;
      const replacesBaseline = !state || forceFresh;
      if (state && forceFresh) {
        // A resync raised from inside a scan must not publish around it.
        const retained = sessionScanRunning ? null : collectBroadcastState({ overlayOnly: true });
        if (!retained?.state) return replySnapshotUnavailable(socket);
        state = retained.state;
      } else if (!state) {
        const clientSnapshot = collectSessionSnapshot({ force: true, reason: 'ws-init' });
        // A superseded or re-entrant scan has no result. A completed empty
        // collection is authoritative, including on the first tab after idle.
        if (!clientSnapshot) return replySnapshotUnavailable(socket);
        state = {
          ...compactGitEventsForWire(clientSnapshot.sessions),
          collisions: clientSnapshot.collisions,
          teams: getTeamsCached({ force: true }),
          usage: usageQuota.fetchUsage(),
        };
      }
      if (replacesBaseline) {
        seq = ++broadcastSeq;
        lastBroadcastState = state;
        lastBroadcastKeyedState = keyedBroadcastState(state);
        const serializedState = JSON.stringify(state);
        lastUnkeyedSignature = lastBroadcastKeyedState ? null : digestBroadcastState(serializedState);
        lastBroadcastStamp = providerSessionsDirty ? -1 : cacheStampCounter;
        serverPerf.lastBroadcastStateBytes = Buffer.byteLength(serializedState);
        // Every client gets this state in full, so the snapshot floor restarts.
        lastDeltaSnapshotAt = Date.now();
      }
      const isScanning = scanning ?? (replacesBaseline ? getSessionScanStatus().scanning : providerDataDirty);
      const snapshotStaleAt = isScanning
        ? staleAt || sessionSnapshotStaleAt || serverPerf.lastDirty?.at || Date.now()
        : null;
      if (isScanning) {
        provisionalInitStaleAt = snapshotStaleAt;
      } else if (replacesBaseline) {
        provisionalInitStaleAt = null;
        providerDataDirty = false;
      }
      const initialMessage = buildFullFrame(state, {
        type: 'init', server: SERVER_IDENTITY, seq, scanning: isScanning, staleAt: snapshotStaleAt,
      });
      const hasPeers = getClientCount() > 1;
      wsSend(socket, initialMessage);
      if (replacesBaseline) {
        // Every delta client shares this sequence. Peers need the new full state,
        // but not the requesting client's init/boot semantics.
        lastBroadcastScan = { scanning: isScanning, staleAt: snapshotStaleAt };
        if (hasPeers) wsBroadcast({ ...initialMessage, type: 'update' }, null, socket);
        if (providerSessionsDirty) {
          // Leave the event loop free to deliver the frame before the scan.
          nextSessionScanAt = Math.max(nextSessionScanAt, Date.now() + SESSION_SCAN_BACKOFF_MIN_MS);
          scheduleCoordinatedSessionWork({ broadcastReason: 'ws-refresh' });
        }
      }
    } catch (err) {
      replySnapshotUnavailable(socket, err);
    }
  }

  // VB-8 — the reply to an init or resync whose new baseline failed, so the
  // client never waits on a swallowed failure: the retained canonical baseline,
  // marked scanning until the next broadcast, or an explicit `snapshot-error`
  // when no baseline exists yet.
  function replySnapshotUnavailable(socket, err) {
    if (err) console.warn('[WS] Snapshot for a client failed:', err?.message || err);
    const state = lastBroadcastState;
    if (!state) {
      wsSend(socket, { type: 'snapshot-error', code: 'snapshot-unavailable', server: SERVER_IDENTITY, timestamp: Date.now() });
      return;
    }
    provisionalInitStaleAt = sessionSnapshotStaleAt || serverPerf.lastDirty?.at || Date.now();
    wsSend(socket, buildFullFrame(state, {
      type: 'init',
      server: SERVER_IDENTITY,
      seq: broadcastSeq,
      scanning: true,
      staleAt: provisionalInitStaleAt,
    }));
  }

  function collectBroadcastState({ force = false, overlayOnly = false } = {}) {
    const stages = {};
    const stage = (label, fn) => {
      const start = Date.now();
      const value = fn();
      stages[label] = Date.now() - start;
      return value;
    };
    const pendingTranscript = overlayOnly && !force && providerSessionsDirty;
    const sessionSnapshot = stage('sessions', () => {
      if (!pendingTranscript) return collectSessionSnapshot({ force, reason: 'broadcast' });
      const sessions = sessionsDuringBackoff();
      if (!sessions) return null;
      return { sessions, collisions: collisionsFor(sessions), generation: sessionDirtyGeneration };
    });
    if (!sessionSnapshot || sessionSnapshot.generation !== sessionDirtyGeneration) {
      return { state: null, stages, generation: null };
    }
    const compacted = stage('git-events-wire', () => compactGitEventsForWire(sessionSnapshot.sessions));
    const state = {
      ...compacted,
      collisions: sessionSnapshot.collisions,
      teams: stage('teams', () => getTeamsCached({ force })),
      usage: stage('usage', () => usageQuota.fetchUsage()),
    };
    const scan = {
      scanning: pendingTranscript,
      staleAt: pendingTranscript ? sessionSnapshotStaleAt : null,
    };
    return { state, scan, stages, generation: sessionSnapshot.generation };
  }

  // The full wire state stores sessions as an array. Reordering is free,
  // and a sparse update changes only the affected rows and separator count.
  function broadcastStateBytes(state, keyed, patch) {
    if (!patch || patch.length > DELTA_MAX_PATCH_OPS) return Buffer.byteLength(JSON.stringify(state));
    const changed = new Set();
    for (const { path } of patch) {
      if (path.startsWith('/sessionOrder/')) continue;
      const match = /^\/sessionsById\/([^/]+)/.exec(path);
      if (!match) return Buffer.byteLength(JSON.stringify(state));
      changed.add(match[1].replaceAll('~1', '/').replaceAll('~0', '~'));
    }
    const before = lastBroadcastKeyedState;
    let bytes = serverPerf.lastBroadcastStateBytes
      + Math.max(0, keyed.sessionOrder.length - 1) - Math.max(0, before.sessionOrder.length - 1);
    for (const id of changed) {
      if (before.sessionsById[id]) bytes -= Buffer.byteLength(JSON.stringify(before.sessionsById[id]));
      if (keyed.sessionsById[id]) bytes += Buffer.byteLength(JSON.stringify(keyed.sessionsById[id]));
    }
    return bytes;
  }

  function broadcastUpdate({ force = false, overlayOnly = false, reason = 'poll' } = {}) {
    if (getClientCount() === 0) return;
    const now = Date.now();
    if (!force && !providerDataDirty && provisionalInitStaleAt === null && !lastBroadcastScan.scanning) return;

    try {
      const collectStart = Date.now();
      const stampAtCollect = cacheStampCounter;
      const { state: nextState, scan, stages, generation } = collectBroadcastState({ force, overlayOnly });
      if (!nextState || generation !== sessionDirtyGeneration) {
        scheduleCoordinatedSessionWork({ broadcastReason: reason });
        return;
      }

      const timestamp = Date.now();
      const scanChanged = lastBroadcastScan.scanning !== scan.scanning
        || lastBroadcastScan.staleAt !== scan.staleAt
        || (provisionalInitStaleAt !== null && !scan.scanning);
      if (!force && stampAtCollect === lastBroadcastStamp && !scanChanged) {
        if (!providerSessionsDirty) providerDataDirty = false;
        return;
      }

      const deltaStart = Date.now();
      const nextKeyedState = keyedBroadcastState(nextState);
      const patch = lastBroadcastKeyedState && nextKeyedState
        ? createJsonPatch(lastBroadcastKeyedState, nextKeyedState)
        : null;
      stages.delta = Date.now() - deltaStart;

      const sigStart = Date.now();
      const serializedState = nextKeyedState ? null : JSON.stringify(nextState);
      const signature = nextKeyedState ? null : digestBroadcastState(serializedState);
      if (!scanChanged && (patch?.length === 0 || (signature && signature === lastUnkeyedSignature))) {
        lastBroadcastStamp = scan.scanning ? -1 : stampAtCollect;
        if (generation === sessionDirtyGeneration && !providerSessionsDirty) providerDataDirty = false;
        return;
      }

      const fullBytes = serializedState !== null ? Buffer.byteLength(serializedState)
        : broadcastStateBytes(nextState, nextKeyedState, patch);
      stages.signature = Date.now() - sigStart;

      const snapshotDue = now - lastDeltaSnapshotAt >= DELTA_SNAPSHOT_INTERVAL_MS;
      // Preserve the full-snapshot fallback when the patch would replace
      // the entire roster and there is no shared Git table to save.
      const replacesRoster = nextState.sessions.length === 1 && !nextState.gitEventFields.length
        && patch?.some(op => op.op === 'replace' && /^\/sessionsById\/[^/]+$/.test(op.path));
      const serializedDelta = snapshotDue || replacesRoster ? null
        : serializeDelta(patch, fullBytes, broadcastSeq, timestamp, scan);

      broadcastSeq++;
      const payload = buildFullFrame(nextState, { ...scan, server: SERVER_IDENTITY, seq: broadcastSeq, timestamp });
      lastUnkeyedSignature = signature;
      serverPerf.lastBroadcastStateBytes = fullBytes;
      lastBroadcastStamp = scan.scanning ? -1 : stampAtCollect;
      lastBroadcastState = nextState;
      lastBroadcastScan = scan;
      lastBroadcastKeyedState = nextKeyedState;
      if (!serializedDelta) lastDeltaSnapshotAt = now;
      wsBroadcast(payload, serializedDelta);
      if (!scan.scanning) provisionalInitStaleAt = null;
      if (generation === sessionDirtyGeneration && !providerSessionsDirty) providerDataDirty = false;
      const elapsed = Date.now() - collectStart;
      recordBroadcast({ elapsed, stages, reason, sessions: payload.sessions.length, clients: getClientCount(), mode: serializedDelta ? 'delta' : 'full', deltaOps: patch ? patch.length : null, ts: now });
      for (const [stage, ms] of Object.entries(stages)) {
        if (ms >= 500) console.log(`[Perf] broadcast ${stage} took ${ms}ms`);
      }
    } catch (err) {
      console.error('[Watch] Failed to process data:', err.message);
    }
  }

  function boundedDebounce(callback, maxWaitMs) {
    let timer = null;
    let maxTimer = null;
    function cancel() {
      if (timer) clearTimeout(timer);
      if (maxTimer) clearTimeout(maxTimer);
      timer = null;
      maxTimer = null;
    }
    function flush() {
      cancel();
      callback();
    }
    function schedule() {
      maxTimer ??= setTimeout(flush, maxWaitMs);
      if (timer) clearTimeout(timer);
      timer = setTimeout(flush, BROADCAST_DEBOUNCE_MS);
    }
    schedule.cancel = cancel;
    return schedule;
  }

  const debouncedBroadcast = boundedDebounce(() => broadcastUpdate({ reason: 'watch' }), 250);
  const debouncedWatchRefresh = boundedDebounce(() => refreshWatchPaths(), 500);

  function scheduleWatchRetry(key, attempt = 0) {
    if (attempt >= 8 || watchRetryTimers.has(key) || !selectedWatchDescriptors.has(key)) return;
    const delay = Math.min(5000, 200 * Math.pow(2, attempt));
    const timer = setTimeout(() => {
      watchRetryTimers.delete(key);
      const wp = selectedWatchDescriptors.get(key);
      if (!wp || activeWatchers.has(key) || isShuttingDown()) return;
      // Under ENOSPC each timer retries only its own path. Rebuilding the
      // topology here used to retry every failed path and reset its backoff.
      if (!installWatcher(wp, key)) scheduleWatchRetry(key, attempt + 1);
    }, delay);
    watchRetryTimers.set(key, timer);
  }

  function recordWatchFailure(wp, key, err, phase = 'setup') {
    serverPerf.watchFailures++;
    const detail = {
      phase,
      type: wp.type,
      path: wp.path,
      provider: wp.provider || wp.providers?.[0] || null,
      recursive: Boolean(wp.recursive),
      message: err?.message || 'watch failed',
      ts: Date.now(),
    };
    recordWatchFailureDetail(detail);
    if (process.env.DEBUG_WATCH) {
      console.log(`[Watch] ${phase} failed for ${key}: ${detail.message}`);
    }
  }

  function descriptorProviders(wp) {
    if (Array.isArray(wp.providers) && wp.providers.length > 0) return wp.providers;
    return wp.provider ? [wp.provider] : [];
  }

  function descriptorEventPath(wp, filename = null) {
    if (wp.type !== 'directory' || !filename) return wp.path;
    const candidate = path.resolve(wp.path, String(filename));
    return isContainedPath(wp.path, candidate) ? candidate : wp.path;
  }

  function descriptorDirtyKind(wp, eventPath) {
    const normalizedPath = String(eventPath || wp.path).toLowerCase();
    const kinds = Array.isArray(wp.kinds) ? wp.kinds : (wp.kind ? [wp.kind] : []);
    if (normalizedPath.includes(`${path.sep}teams${path.sep}`) || normalizedPath.endsWith(`${path.sep}teams`)) return 'teams';
    if (kinds.length === 1) return kinds[0];
    if (normalizedPath.endsWith('.jsonl') && (wp.scopes?.includes('active') || wp.scopes?.includes('recent'))) {
      return 'transcript';
    }
    if (kinds.includes('transcript') && wp.scopes?.includes('active')) return 'transcript';
    if (kinds.includes('metadata')) return 'metadata';
    return kinds[0] || 'discovery';
  }

  function dirtyDescriptorForWatch(wp, reason, filename = null, provider = descriptorProviders(wp)[0] || null) {
    const sessionIds = Array.isArray(wp.sessionIds) ? wp.sessionIds : (wp.sessionId ? [wp.sessionId] : []);
    const projects = Array.isArray(wp.projects) ? wp.projects : (wp.project ? [wp.project] : []);
    const eventPath = descriptorEventPath(wp, filename);
    return {
      provider,
      path: eventPath,
      kind: descriptorDirtyKind(wp, eventPath),
      reason,
      sessionId: sessionIds.length === 1 ? sessionIds[0] : null,
      project: projects.length === 1 ? projects[0] : null,
    };
  }

  function markWatchDescriptorDirty(wp, reason, filename = null) {
    const providers = descriptorProviders(wp);
    for (const provider of providers.length ? providers : [null]) {
      markProviderDataDirty(dirtyDescriptorForWatch(wp, reason, filename, provider));
    }
  }

  function addWatchFallback(wp, key, err) {
    const now = Date.now();
    if (!recursiveWatchFallbacks.has(key)) {
      const fallback = {
        wp,
        key,
        signature: null,
        lastScanAt: 0,
        lastSignatureAt: null,
        lastForcedAt: now,
        entriesScanned: 0,
        baselinePending: true,
        lastError: err?.message || null,
      };
      try {
        if (fs.existsSync(wp.path)) {
          const sample = getWatchFallbackSignature(wp, WATCH_FALLBACK_MAX_ENTRIES);
          fallback.signature = sample.signature;
          fallback.entriesScanned = sample.entriesScanned;
          fallback.lastSignatureAt = now;
          fallback.baselinePending = false;
          fallback.lastError = err?.message || null;
        }
      } catch (baselineErr) {
        fallback.lastError = baselineErr.message;
      }
      recursiveWatchFallbacks.set(key, fallback);
    } else {
      const fallback = recursiveWatchFallbacks.get(key);
      fallback.wp = wp;
      fallback.lastError = err?.message || fallback.lastError;
    }
    serverPerf.recursiveWatchFallbacks = recursiveWatchFallbacks.size;
  }

  function descriptorMatchesFilename(wp, filename) {
    const filters = Array.isArray(wp.filters) ? wp.filters : (wp.filter ? [wp.filter] : []);
    if (filters.length === 0 || !filename) return true;
    const name = String(filename);
    return filters.some((filter) => name.endsWith(filter));
  }

  function _walkDirForSignature(root, wp, budget) {
    const stack = [{ dir: root, depth: 0 }];
    const hash = crypto.createHash('sha1');
    let entriesScanned = 0;
    let files = 0;
    let totalSize = 0;
    let truncated = false;
    let errors = 0;

    while (stack.length > 0 && entriesScanned < budget) {
      const current = stack.pop();
      let dirents;
      try {
        dirents = fs.readdirSync(current.dir, { withFileTypes: true })
          .sort((a, b) => a.name.localeCompare(b.name));
      } catch {
        errors++;
        continue;
      }

      for (const dirent of dirents) {
        if (entriesScanned >= budget) {
          truncated = true;
          break;
        }
        entriesScanned++;

        const entryPath = path.join(current.dir, dirent.name);
        let stat = null;
        try {
          stat = fs.statSync(entryPath);
        } catch {
          errors++;
        }

        if (dirent.isDirectory()) {
          hash.update(`d:${path.relative(root, entryPath)}:${Math.round(stat?.mtimeMs || 0)}\n`);
          if (wp.recursive && current.depth < WATCH_FALLBACK_MAX_DEPTH) {
            stack.push({ dir: entryPath, depth: current.depth + 1 });
          }
          continue;
        }

        if (!dirent.isFile()) continue;
        if (!descriptorMatchesFilename(wp, dirent.name)) continue;
        files++;
        totalSize += stat?.size || 0;
        hash.update(`f:${path.relative(root, entryPath)}:${Math.round(stat?.mtimeMs || 0)}:${stat?.size || 0}\n`);
      }
    }

    if (stack.length > 0) truncated = true;
    return {
      signature: hash.digest('hex'),
      entriesScanned,
      files,
      totalSize,
      truncated,
      errors,
    };
  }

  function getWatchFallbackSignature(wp, budget = WATCH_FALLBACK_MAX_ENTRIES) {
    if (wp.type === 'file') {
      let signature = 'missing';
      let errors = 0;
      let entriesScanned = 0;
      try {
        const stat = fs.statSync(wp.path);
        entriesScanned = 1;
        signature = `${stat.dev}:${stat.ino}:${Math.round(stat.mtimeMs)}:${stat.size}`;
      } catch {
        errors = 1;
      }
      return { signature, entriesScanned, files: signature === 'missing' ? 0 : 1, totalSize: 0, truncated: false, errors };
    }

    try {
      const rootStat = fs.statSync(wp.path);
      const walk = _walkDirForSignature(wp.path, wp, budget);
      return {
        ...walk,
        signature: `${Math.round(rootStat.mtimeMs)}:${walk.signature}:${walk.files}:${walk.totalSize}:${walk.truncated ? 1 : 0}:${walk.errors}`,
      };
    } catch {
      return { signature: 'missing', entriesScanned: 0, files: 0, totalSize: 0, truncated: false, errors: 1 };
    }
  }

  function runRecursiveWatchFallbackChecks() {
    const now = Date.now();
    let budgetLeft = WATCH_FALLBACK_MAX_ENTRIES;
    for (const fallback of recursiveWatchFallbacks.values()) {
      if (activeWatchers.has(fallback.key)) {
        recursiveWatchFallbacks.delete(fallback.key);
        continue;
      }
      if (!selectedWatchDescriptors.has(fallback.key)) {
        recursiveWatchFallbacks.delete(fallback.key);
        continue;
      }
      if (now - fallback.lastScanAt < WATCH_FALLBACK_SCAN_INTERVAL_MS) continue;
      if (budgetLeft <= 0) break;
      fallback.lastScanAt = now;

      try {
        const sample = getWatchFallbackSignature(fallback.wp, budgetLeft);
        budgetLeft -= sample.entriesScanned;
        serverPerf.fallbackScans++;
        serverPerf.fallbackEntriesScanned += sample.entriesScanned;
        const maxAgeDue = now - fallback.lastForcedAt >= WATCH_FALLBACK_MAX_AGE_MS;
        const shouldMarkDirty = fallback.baselinePending
          || (fallback.signature && sample.signature !== fallback.signature)
          || maxAgeDue;
        if (shouldMarkDirty) {
          serverPerf.fallbackChanges++;
          markWatchDescriptorDirty(fallback.wp, maxAgeDue
            ? `stat-fallback-max-age:${path.basename(fallback.wp.path)}`
            : `stat-fallback:${path.basename(fallback.wp.path)}`);
          debouncedBroadcast();
        }
        if (maxAgeDue) fallback.lastForcedAt = now;
        fallback.signature = sample.signature;
        fallback.entriesScanned = sample.entriesScanned;
        fallback.lastSignatureAt = now;
        fallback.baselinePending = false;
        fallback.lastError = null;
      } catch (err) {
        fallback.lastError = err.message;
        if (process.env.DEBUG_WATCH) {
          console.log(`[Watch] fallback scan failed for ${fallback.key}: ${err.message}`);
        }
      }
    }
    serverPerf.recursiveWatchFallbacks = recursiveWatchFallbacks.size;
  }

  // ─── File watching (multi-provider) ────────────────────────

  function watchKey(wp) {
    return `${wp.type}:${wp.path}`;
  }

  function canonicalWatchPath(filePath) {
    const resolved = path.resolve(String(filePath || ''));
    try {
      return realpathSync(resolved);
    } catch {
      return resolved;
    }
  }

  function canonicalizeWatchDescriptors(watchPaths = []) {
    const merged = new Map();
    for (const raw of watchPaths) {
      if (!raw || !['file', 'directory'].includes(raw.type) || !raw.path) continue;
      const canonicalPath = canonicalWatchPath(raw.path);
      const key = `${raw.type}:${canonicalPath}`;
      const rawFilters = [raw.filter, ...(Array.isArray(raw.filters) ? raw.filters : [])]
        .map((filter) => String(filter || ''))
        .filter(Boolean);
      const rawScopes = Array.isArray(raw.scopes) && raw.scopes.length > 0 ? raw.scopes : [raw.scope];
      const scopes = rawScopes.filter((scope) => ['active', 'recent', 'discovery', 'static'].includes(scope));
      if (scopes.length === 0) scopes.push('discovery');
      const scope = scopes.includes('active') ? 'active' : (scopes.includes('recent') ? 'recent' : scopes[0]);
      const dynamic = typeof raw.dynamic === 'boolean'
        ? raw.dynamic
        : scope === 'active' || scope === 'recent';
      const defaultPriority = scope === 'active'
        ? (raw.type === 'file' ? 0 : 1)
        : (scope === 'recent' ? (raw.type === 'file' ? 2 : 3) : 4);
      const priority = Number.isFinite(Number(raw.priority)) ? Number(raw.priority) : defaultPriority;
      const providers = Array.isArray(raw.providers) ? raw.providers : [raw.provider];
      const rawKinds = Array.isArray(raw.kinds) ? raw.kinds : [raw.kind];
      const rawSessionIds = Array.isArray(raw.sessionIds) ? raw.sessionIds : [raw.sessionId];
      const rawProjects = Array.isArray(raw.projects) ? raw.projects : [raw.project];
      let descriptor = merged.get(key);
      if (!descriptor) {
        descriptor = {
          type: raw.type,
          path: canonicalPath,
          filters: new Set(),
          matchAll: rawFilters.length === 0,
          providers: new Set(),
          scopes: new Set(),
          kinds: new Set(),
          sessionIds: new Set(),
          projects: new Set(),
          dynamic,
          probe: Boolean(raw.probe),
          priority,
          activity: Number(raw.activity) || 0,
          recursive: false,
        };
        merged.set(key, descriptor);
      } else {
        descriptor.dynamic = descriptor.dynamic && dynamic;
        descriptor.probe = descriptor.probe || Boolean(raw.probe);
        descriptor.priority = Math.min(descriptor.priority, priority);
        descriptor.activity = Math.max(descriptor.activity, Number(raw.activity) || 0);
        if (rawFilters.length === 0) descriptor.matchAll = true;
      }
      if (!descriptor.matchAll) rawFilters.forEach((filter) => descriptor.filters.add(filter));
      providers.filter(Boolean).forEach((provider) => descriptor.providers.add(String(provider)));
      scopes.forEach((value) => descriptor.scopes.add(value));
      rawKinds.filter(Boolean).forEach((kind) => descriptor.kinds.add(String(kind)));
      rawSessionIds.filter(Boolean).forEach((sessionId) => descriptor.sessionIds.add(String(sessionId)));
      rawProjects.filter(Boolean).forEach((project) => descriptor.projects.add(String(project)));
    }

    return Array.from(merged.values()).map((descriptor) => {
      const providers = Array.from(descriptor.providers).sort();
      const scopes = Array.from(descriptor.scopes).sort();
      const kinds = Array.from(descriptor.kinds).sort();
      const sessionIds = Array.from(descriptor.sessionIds).sort();
      const projects = Array.from(descriptor.projects).sort();
      return {
        type: descriptor.type,
        path: descriptor.path,
        filters: descriptor.matchAll ? [] : Array.from(descriptor.filters).sort(),
        providers,
        provider: providers[0] || null,
        scopes,
        scope: scopes.includes('active') ? 'active' : (scopes.includes('recent') ? 'recent' : 'discovery'),
        kinds,
        kind: kinds.length === 1 ? kinds[0] : null,
        sessionIds,
        sessionId: sessionIds.length === 1 ? sessionIds[0] : null,
        projects,
        project: projects.length === 1 ? projects[0] : null,
        dynamic: descriptor.dynamic,
        probe: descriptor.probe,
        priority: descriptor.priority,
        activity: descriptor.activity,
        recursive: false,
      };
    });
  }

  function selectWatchDescriptors(descriptors, { includeDynamic = dynamicWatchersEnabled } = {}) {
    const stable = descriptors.filter((descriptor) => !descriptor.dynamic);
    const requestedDynamic = descriptors.filter((descriptor) => descriptor.dynamic)
      .sort((a, b) => a.priority - b.priority || b.activity - a.activity || a.path.localeCompare(b.path));
    const dynamic = includeDynamic ? requestedDynamic.slice(0, WATCH_DYNAMIC_CAP) : [];
    return {
      selected: [...stable, ...dynamic],
      stable,
      requestedDynamic,
      dynamic,
    };
  }

  function selectProbeDescriptors(descriptors, { includeDynamic = dynamicWatchersEnabled } = {}) {
    return descriptors
      .filter((descriptor) => descriptor.probe && (!descriptor.dynamic || includeDynamic))
      .sort((a, b) => a.priority - b.priority || b.activity - a.activity || a.path.localeCompare(b.path))
      .slice(0, WATCH_ACTIVE_PROBE_CAP);
  }

  function installWatcher(wp, key) {
    if (!fs.existsSync(wp.path)) return false;
    try {
      const watcher = fs.watch(wp.path, (eventType, filename) => handleWatchEvent(key, eventType, filename));
      watcher.on?.('error', (watchError) => {
        const entry = activeWatchers.get(key);
        if (entry?.watcher !== watcher) return;
        closeWatcherEntry(key);
        const err = watchError instanceof Error ? watchError : new Error('watcher emitted error');
        recordWatchFailure(entry.descriptor, key, err, 'runtime');
        addWatchFallback(entry.descriptor, key, err);
        scheduleWatchRetry(key);
      });
      activeWatchers.set(key, { watcher, descriptor: wp });
      recursiveWatchFallbacks.delete(key);
      serverPerf.activeWatchPaths = activeWatchers.size;
      serverPerf.recursiveWatchFallbacks = recursiveWatchFallbacks.size;
      serverPerf[wp.dynamic ? 'dynamicWatchPaths' : 'stableWatchPaths']++;
      return true;
    } catch (err) {
      recordWatchFailure(wp, key, err, 'setup');
      addWatchFallback(wp, key, err);
      return false;
    }
  }

  function closeWatcherEntry(key) {
    const entry = activeWatchers.get(key);
    if (!entry) return;
    try { entry.watcher.close(); } catch { /* ignore */ }
    activeWatchers.delete(key);
    serverPerf.activeWatchPaths = activeWatchers.size;
    serverPerf[entry.descriptor.dynamic ? 'dynamicWatchPaths' : 'stableWatchPaths']--;
  }

  function handleWatchEvent(key, eventType, filename) {
    const wp = activeWatchers.get(key)?.descriptor || selectedWatchDescriptors.get(key);
    if (!wp) return;
    const isRelevant = wp.type === 'directory' || eventType === 'change' || eventType === 'rename';
    if (!isRelevant) return;
    if (wp.type === 'directory' && !descriptorMatchesFilename(wp, filename)) return;

    if (wp.type === 'file' && eventType === 'rename') {
      closeWatcherEntry(key);
      scheduleWatchRetry(key);
    }

    if (eventType === 'rename' || (wp.type === 'directory' && !filename)) debouncedWatchRefresh();
    markWatchDescriptorDirty(wp, `${wp.type}:${path.basename(wp.path)}`, filename);
    debouncedBroadcast();
  }

  function refreshWatchPaths(initialWatchPaths = null, { sessions = null } = {}) {
    let watchPaths = initialWatchPaths;
    if (!Array.isArray(watchPaths)) {
      let sessionSnapshot = Array.isArray(sessions) ? sessions : [];
      if (!Array.isArray(sessions) && dynamicWatchersEnabled) {
        const collection = safeCollect(
          'getAllSessions for watch paths',
          () => collectSessionSnapshot({ reason: 'watch-path-refresh', refreshingPaths: true }),
          null,
        );
        if (!collection || collection.generation !== sessionDirtyGeneration) {
          scheduleCoordinatedSessionWork({ refreshWatchPaths: true });
          return false;
        }
        sessionSnapshot = collection.live;
      }
      watchPaths = safeCollect('getAllWatchPaths', () => getAllWatchPaths({
        sessions: sessionSnapshot,
        activeThresholdMs: ACTIVE_THRESHOLD_MS,
      }), []);
      watchedSessionIds = new Set(sessionSnapshot.map(row => row.sessionId));
    }
    const canonical = canonicalizeWatchDescriptors(watchPaths);
    const selection = selectWatchDescriptors(canonical);
    latestWatchDescriptors = canonical;
    selectedWatchDescriptors = new Map(selection.selected.map((descriptor) => [watchKey(descriptor), descriptor]));
    const probes = selectProbeDescriptors(canonical);
    activeProbeDescriptors = new Map(probes.map((descriptor) => [watchKey(descriptor), descriptor]));
    const nextKeys = new Set(selectedWatchDescriptors.keys());
    let added = 0;

    for (const wp of selection.selected) {
      const key = watchKey(wp);
      const existing = activeWatchers.get(key);
      if (existing) {
        existing.descriptor = wp;
        continue;
      }
      if (watchRetryTimers.has(key)) continue;
      if (installWatcher(wp, key)) added++;
      else scheduleWatchRetry(key);
    }

    let removed = 0;
    for (const key of activeWatchers.keys()) {
      if (nextKeys.has(key)) continue;
      closeWatcherEntry(key);
      removed++;
    }

    for (const key of recursiveWatchFallbacks.keys()) {
      if (nextKeys.has(key)) continue;
      recursiveWatchFallbacks.delete(key);
    }
    for (const [key, timer] of watchRetryTimers) {
      if (nextKeys.has(key)) continue;
      clearTimeout(timer);
      watchRetryTimers.delete(key);
    }
    for (const key of watchProbeSignatures.keys()) {
      if (!activeProbeDescriptors.has(key)) watchProbeSignatures.delete(key);
    }

    if (added > 0 || removed > 0) {
      console.log(`[Watch] ${activeWatchers.size} paths are now being watched`);
    }
    serverPerf.configuredWatchPaths = watchPaths.length;
    serverPerf.canonicalWatchPaths = canonical.length;
    serverPerf.activeWatchPaths = activeWatchers.size;
    serverPerf.stableWatchPaths = selection.stable.filter((descriptor) => activeWatchers.has(watchKey(descriptor))).length;
    serverPerf.dynamicWatchPathsRequested = selection.requestedDynamic.length;
    serverPerf.dynamicWatchPaths = selection.dynamic.filter((descriptor) => activeWatchers.has(watchKey(descriptor))).length;
    serverPerf.dynamicWatchPathsDropped = Math.max(0, selection.requestedDynamic.length - selection.dynamic.length);
    serverPerf.probeWatchPaths = probes.length;
    serverPerf.recursiveWatchFallbacks = recursiveWatchFallbacks.size;
    // Even a changing topology must respect the /proc diagnostic TTL.
    sampleLinuxWatcherCount();
    return true;
  }

  function watchProbeStat(wp) {
    try {
      return fs.statSync(wp.path);
    } catch {
      return null;
    }
  }

  function watchProbeSignature(stat) {
    return stat ? `${stat.dev}:${stat.ino}:${Math.round(stat.mtimeMs)}:${stat.size}` : 'missing';
  }

  function runActiveWatchProbes() {
    if (getClientCount() === 0) return false;
    const probes = Array.from(activeProbeDescriptors.entries())
      .sort(([, a], [, b]) => a.priority - b.priority || b.activity - a.activity)
      .slice(0, WATCH_ACTIVE_PROBE_CAP);
    let changed = false;
    for (const [key, wp] of probes) {
      const signature = watchProbeSignature(watchProbeStat(wp));
      const previous = watchProbeSignatures.get(key);
      watchProbeSignatures.set(key, signature);
      serverPerf.probeScans++;
      if (previous === undefined || previous === signature) continue;
      serverPerf.probeChanges++;
      changed = true;
      markWatchDescriptorDirty(wp, `active-probe:${path.basename(wp.path)}`);
      if (wp.type === 'directory' || signature === 'missing' || previous === 'missing') debouncedWatchRefresh();
    }
    serverPerf.probeWatchPaths = probes.length;
    return changed;
  }

  // Close the gap between reading each transcript and installing its watcher.
  // Seed probes now so their first tick also catches later writes.
  function closeInitialWatchGap() {
    const { startedAt } = sessionCollectionSnapshot;
    for (const wp of latestWatchDescriptors) {
      if (!wp.dynamic || wp.type !== 'file') continue;
      const key = watchKey(wp);
      const stat = watchProbeStat(wp);
      if (activeProbeDescriptors.has(key)) watchProbeSignatures.set(key, watchProbeSignature(stat));
      if (stat && Math.round(stat.mtimeMs) >= startedAt) {
        markWatchDescriptorDirty(wp, 'initial-scan-write');
        debouncedBroadcast();
      }
    }
  }

  function onFirstWebSocketClient() {
    if (dynamicWatchRetireTimer) {
      clearTimeout(dynamicWatchRetireTimer);
      dynamicWatchRetireTimer = null;
    }
    dynamicWatchersEnabled = true;
    if (sessionCollectionSnapshot) {
      refreshWatchPaths(null, { sessions: sessionCollectionSnapshot.live });
      // Retained state is older than the watchers by design and its scan is
      // already queued, so the check follows that scan instead.
      watchGapCheckPending = providerSessionsDirty;
      if (!watchGapCheckPending) closeInitialWatchGap();
    } else {
      refreshWatchPaths(latestWatchDescriptors);
    }
  }

  function onLastWebSocketClient() {
    if (isShuttingDown()) return;
    if (dynamicWatchRetireTimer || !dynamicWatchersEnabled) return;
    dynamicWatchRetireTimer = setTimeout(() => {
      dynamicWatchRetireTimer = null;
      if (getClientCount() > 0) return;
      dynamicWatchersEnabled = false;
      refreshWatchPaths(latestWatchDescriptors);
    }, WATCH_ZERO_CLIENT_GRACE_MS);
  }

  function watcherTopologySnapshot() {
    return {
      installed: activeWatchers.size,
      stableInstalled: serverPerf.stableWatchPaths,
      dynamicInstalled: serverPerf.dynamicWatchPaths,
      dynamicEnabled: dynamicWatchersEnabled,
      probes: activeProbeDescriptors.size,
      fallbacks: recursiveWatchFallbacks.size,
      recentFailures: serverPerf.watchFailureDetails.slice(),
    };
  }

  function activeGitProjects() {
    return Array.from(lastCanonicalActiveProjects).slice(0, GIT_STATE_MAX_PROJECTS);
  }

  // Share bounded ref metadata with enrichment without adding watchers.
  function scanActiveProjectGitState() {
    if (getClientCount() === 0) return;
    const now = Date.now();
    if (now - lastGitStateScanAt < GIT_STATE_SCAN_INTERVAL_MS) return;
    lastGitStateScanAt = now;

    const projects = activeGitProjects();
    serverPerf.gitStateScans++;
    serverPerf.gitStateProjects += projects.length;
    const activeProjects = new Set(projects);
    for (const project of activeProjectGitState.keys()) {
      if (!activeProjects.has(project)) activeProjectGitState.delete(project);
    }

    const changedProjects = [];
    for (const project of projects) {
      const signature = projectGitStateSignature(project);
      if (!signature) continue;
      const previous = activeProjectGitState.get(project);
      activeProjectGitState.set(project, signature);
      if (previous && previous !== signature) changedProjects.push(project);
    }

    for (const project of changedProjects) {
      markProviderDataDirty({
        provider: null,
        path: project,
        kind: 'git',
        reason: 'git-state',
        project,
      });
    }
    serverPerf.gitStateChanges += changedProjects.length;
  }

  function reconcileWatchTopology() {
    const now = Date.now();
    markProviderDataDirty({ kind: 'reconcile', reason: 'max-age-reconciliation' });
    // Without a client nothing broadcasts, so nothing else collects. Residency and
    // the day's spend still need to see a turn that ends while nobody watches.
    if (getClientCount() === 0) {
      safeCollect('idle session collection', () => collectSessionSnapshot({ reason: 'idle' }));
    }
    // Runs with or without clients: the tail cache fills from transcript scans
    // either way, and the LRU cap stays as the backstop (SV-2).
    pruneTailStates(ACTIVE_THRESHOLD_MS + TAIL_PRUNE_GRACE_MS);
    refreshWatchPaths();
    lastReconciliationAt = now;
    serverPerf.reconciliations++;
  }

  function startFileWatcher(initialWatchPaths = null) {
    refreshWatchPaths(initialWatchPaths);
    lastReconciliationAt = Date.now();
    if (watcherSchedulerTimer) return;
    watcherSchedulerTimer = setInterval(() => {
      const probeChanged = runActiveWatchProbes();
      if (!providerSessionsDirty && claudeAdapter.registryProcessChanged()) {
        markProviderDataDirty({ provider: 'claude', kind: 'metadata', reason: 'registry-process-exit' });
      }
      runRecursiveWatchFallbackChecks();
      scanActiveProjectGitState();
      const reconciliationDue = Date.now() - lastReconciliationAt >= WATCH_RECONCILIATION_INTERVAL_MS;
      if (reconciliationDue) reconcileWatchTopology();
      if (getClientCount() > 0) {
        broadcastUpdate({ reason: reconciliationDue ? 'reconciliation' : (probeChanged ? 'active-probe' : 'interval') });
      }
    }, BROADCAST_POLL_INTERVAL);
    console.log('[Watch] Started bounded 2-second active probe');
  }

  function getWatchPerf() {
    return {
      sessionResidency: sessionResidency.getDiagnostics(),
      recursiveWatchFallbackDetails: Array.from(recursiveWatchFallbacks.values()).map((fallback) => ({
        path: fallback.wp.path,
        provider: fallback.wp.provider || null,
        filters: fallback.wp.filters || (fallback.wp.filter ? [fallback.wp.filter] : []),
        baselinePending: Boolean(fallback.baselinePending),
        lastScanAt: fallback.lastScanAt || null,
        lastSignatureAt: fallback.lastSignatureAt || null,
        lastForcedAt: fallback.lastForcedAt || null,
        entriesScanned: fallback.entriesScanned || 0,
        lastError: fallback.lastError || null,
      })),
      cacheStampCounter,
      lastBroadcastStamp,
      dynamicWatchersEnabled,
      lastReconciliationAt,
      cachedTeams: teamsCache.teams,
      broadcastSessions: lastBroadcastState?.sessions,
      cacheSizes: {
        activeProjectGitState: { entries: activeProjectGitState.size },
        watchFallbacks: { entries: recursiveWatchFallbacks.size },
        watchProbeSignatures: { entries: watchProbeSignatures.size },
        activeProbeDescriptors: { entries: activeProbeDescriptors.size },
        watchRetries: { entries: watchRetryTimers.size },
      },
      dirty: {
        providerDataDirty,
        teamsDirty,
        generation: sessionDirtyGeneration,
        snapshotGeneration: sessionCollectionSnapshot?.generation || null,
        scanRunning: sessionScanRunning,
        scanScheduled: Boolean(sessionScanTimer),
        lastScanDurationMs: lastSessionScanDurationMs,
        nextScanAt: nextSessionScanAt || null,
        staleAt: sessionSnapshotStaleAt,
      },
    };
  }

  function stopWatchTimers() {
    debouncedBroadcast.cancel();
    debouncedWatchRefresh.cancel();
    for (const timer of [hookOverlayBroadcastTimer, sessionScanTimer, dynamicWatchRetireTimer]) {
      if (timer) clearTimeout(timer);
    }
    clearInterval(watcherSchedulerTimer);
    lastOverlayBroadcastAt = -Infinity;
    lastOverlayBroadcastMs = 0;
    overlayReasons.clear();
    hookOverlayBroadcastTimer = null;
    sessionScanTimer = null;
    dynamicWatchRetireTimer = null;
    watcherSchedulerTimer = null;
  }

  function clearWatchers() {
    for (const timer of watchRetryTimers.values()) clearTimeout(timer);
    watchRetryTimers.clear();
    for (const key of Array.from(activeWatchers.keys())) closeWatcherEntry(key);
    recursiveWatchFallbacks.clear();
    watchProbeSignatures.clear();
    recentDirtyMarks.clear();
    selectedWatchDescriptors.clear();
    activeProbeDescriptors.clear();
  }

  return {
    broadcastUpdate,
    buildRecoveryFrame,
    canonicalizeWatchDescriptors,
    clearWatchers,
    collectSessionsForClients,
    debouncedBroadcast,
    dirtyDescriptorForWatch,
    getCachedTeams: () => teamsCache.teams,
    getLiveSessionsForPortrait,
    getSessionScanStatus,
    getTeamsCached,
    getWatchFallbackSignature,
    getWatchPerf,
    markProviderDataDirty,
    onFirstWebSocketClient,
    onLastWebSocketClient,
    printStartupStats,
    refreshWatchPaths,
    selectProbeDescriptors,
    selectWatchDescriptors,
    sendInitialData,
    sendUpgradeSnapshot,
    startFileWatcher,
    stopWatchTimers,
    watcherTopologySnapshot,
  };
}

module.exports = {
  buildProvidersPayload,
  createWatchManager,
  handleGetProviders,
  sanitizeErrorCode,
  serializeProviderHealth,
  WATCH_ACTIVE_PROBE_CAP,
  WATCH_DYNAMIC_CAP,
  WATCH_FALLBACK_MAX_AGE_MS,
  WATCH_FALLBACK_MAX_ENTRIES,
};
