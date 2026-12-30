const adapters = require('../adapters');
const {
  getAllSessions, getCachedSessionsWithOverlays, getAllWatchPaths, getActiveProviders, getProviderHealth,
  invalidateSessionCaches, normalizeDirtyDescriptor, orchestratedThreadState,
} = adapters;
const { pruneTailStates } = require('../adapters/shared');
const { compactGitEventsForWire } = require('../adapters/gitEvents');
const { SessionResidency } = require('../services/sessionResidency');
const { DEPARTED_GRACE_MS, detectCollisions } = require('../services/workingSet');
const usageQuota = require('../services/usageQuota');
const {
  buildFullFrame, createJsonPatch, DELTA_MAX_PATCH_OPS, DELTA_SNAPSHOT_INTERVAL_MS,
  digestBroadcastState, keyedBroadcastState, serializeDelta,
} = require('./broadcastState');
const { sendApiPayload } = require('./httpStatic');
const {
  createWatchTopology, WATCH_ACTIVE_PROBE_CAP, WATCH_DYNAMIC_CAP, WATCH_FALLBACK_MAX_AGE_MS, WATCH_FALLBACK_MAX_ENTRIES,
} = require('./watchTopology');

const STARTUP_STATS_WARNING_MS = 1500;
const WATCH_RECONCILIATION_INTERVAL_MS = 30_000;
// SV-2 — a tail window is stale once its transcript has been quiet for the
// active window plus this grace, so ended sessions leave the shared cache.
const TAIL_PRUNE_GRACE_MS = 10 * 60 * 1000;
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
  onSessionsCollected = () => {}, peerSync = null,
}) {
  const ACTIVE_THRESHOLD_MS = 2 * 60 * 1000; // 2 minutes
  // Sessions with unresolved tool calls are held past the active window so slow
  // work and prompts stay visible. Finished turns use the browser departure grace.
  const sessionResidency = new SessionResidency({
    registrySettled: session => claudeAdapter?.registrySettled?.(session),
    threadState: orchestratedThreadState,
  });

  const collisionsFor = createCollisionCache();
  let hookOverlayBroadcastTimer = null;
  let hookOverlayDelayed = false;
  let lastOverlayBroadcastAt = -Infinity;
  let lastOverlayBroadcastMs = 0;
  const overlayReasons = new Set();
  let watcherSchedulerTimer = null;
  // Only rosters without unique IDs need a digest for change detection.
  let lastUnkeyedSignature = null;
  // Cache invalidations bump the stamp so idle polls can skip the diff.
  let cacheStampCounter = 0;
  let lastBroadcastStamp = -1;
  let providerDataDirty = true;
  let providerSessionsDirty = true;
  let localOverlayDirty = true;
  let peerDataDirty = false;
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
  let backoffSnapshot = null;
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
  const recentDirtyMarks = new Map();
  let watchedSessionIds = new Set();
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

    const isPeerDirty = dirty.kind === 'peer';
    if (!isPeerDirty && sessionSnapshotStaleAt === null) sessionSnapshotStaleAt = now;
    sessionDirtyGeneration++;
    backoffSnapshot = null;
    providerDataDirty = true;
    if (isPeerDirty) {
      peerDataDirty = true;
    } else if (dirty.kind === 'overlay') {
      localOverlayDirty = true;
    } else {
      providerSessionsDirty = true;
      localOverlayDirty = true;
    }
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
    if (isPeerDirty) {
      if (getClientCount() > 0) {
        scheduleHookOverlayBroadcast(dirty.reason, false);
      } else if (sessionCollectionSnapshot && !sessionScanRunning && !providerSessionsDirty && !localOverlayDirty) {
        // Keep idle spend and REST reads current without scanning local disk.
        collectSessionSnapshot({ reason: dirty.reason || 'peer' });
      }
    } else if (dirty.kind !== 'overlay') {
      invalidateSessionCaches({ provider: dirty.provider, dirty });
    } else {
      scheduleHookOverlayBroadcast(dirty.reason, dirty.urgent);
    }
    if (process.env.DEBUG_WATCH) {
      const scope = dirty.provider ? ` provider=${dirty.provider}` : ' provider=all';
      console.log(`[Watch] dirty: ${dirty.reason} kind=${dirty.kind}${scope}`);
    }
    return true;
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
        if (topology.dynamicWatchersEnabled) topology.closeInitialWatchGap(sessionCollectionSnapshot.startedAt);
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
    if (!sessionCollectionSnapshot?.live) return null;
    const disk = sessionCollectionSnapshot.live.filter(row => !row.hobotnica?.pushOnly);
    return adapters.foldSessionOverlays(disk, Date.now(), ACTIVE_THRESHOLD_MS);
  }

  function combineWithPeers(localSessions, localCollisions) {
    if (!peerSync) return { sessions: localSessions, collisions: localCollisions };
    return peerSync.mergeWithLocal(localSessions, localCollisions);
  }

  function snapshotDuringBackoff() {
    if (backoffSnapshot?.generation === sessionDirtyGeneration) return backoffSnapshot;
    const generation = sessionDirtyGeneration;
    const cached = cachedLiveWithOverlays();
    if (!cached) return null;
    const localSessions = mergeResidents(cached);
    const localCollisions = collisionsFor(localSessions);
    const { sessions, collisions } = combineWithPeers(localSessions, localCollisions);
    backoffSnapshot = { generation, sessions, collisions };
    return backoffSnapshot;
  }

  function mergeResidents(live) {
    const now = Date.now();
    const merged = sessionResidency.merge(live, now);
    if (merged.length === live.length) return merged;
    // Push folding rebuilds focus aliases and cross-provider links for the
    // entire roster. Regenerate synthetic rows once from the disk-backed set.
    const disk = merged.filter(row => !row.hobotnica?.pushOnly);
    return sessionResidency.commitResidentResolutions(adapters.foldSessionOverlays(disk, now, ACTIVE_THRESHOLD_MS));
  }

  function collectSessionSnapshot({ force = false, reason = 'collection', refreshingPaths = false } = {}) {
    if (!providerSessionsDirty && sessionCollectionSnapshot?.generation === sessionDirtyGeneration) {
      return sessionCollectionSnapshot;
    }
    if (sessionScanRunning) {
      scheduleCoordinatedSessionWork({ broadcastReason: getClientCount() > 0 ? reason : null });
      return null;
    }
    const peerOnly = !force && !providerSessionsDirty && !localOverlayDirty && Boolean(sessionCollectionSnapshot);
    if (peerOnly) {
      const generation = sessionDirtyGeneration;
      const { sessions, collisions } = combineWithPeers(
        sessionCollectionSnapshot.localSessions,
        sessionCollectionSnapshot.localCollisions,
      );
      if (peerDataDirty) onSessionsCollected(sessions);
      backoffSnapshot = null;
      sessionCollectionSnapshot = {
        ...sessionCollectionSnapshot,
        generation,
        sessions,
        collisions,
        reason,
      };
      if (generation === sessionDirtyGeneration) peerDataDirty = false;
      return sessionCollectionSnapshot;
    }

    const overlayOnly = !force && !providerSessionsDirty;
    if (!force && !overlayOnly && Date.now() < nextSessionScanAt) return null;

    const generation = sessionDirtyGeneration;
    const startedAt = Date.now();
    sessionScanRunning = true;
    try {
      const live = getAllSessions(ACTIVE_THRESHOLD_MS, { force, overlayOnly });
      topology.updateCanonicalActiveProjects(live);
      const localSessions = mergeResidents(live);
      const localCollisions = collisionsFor(localSessions);
      const { sessions, collisions } = combineWithPeers(localSessions, localCollisions);
      const elapsed = Date.now() - startedAt;
      if (!overlayOnly) {
        lastSessionScanDurationMs = elapsed;
        onSessionsCollected(sessions);
      } else if (peerDataDirty) {
        onSessionsCollected(sessions);
      }
      backoffSnapshot = null;
      sessionCollectionSnapshot = {
        generation,
        live,
        localSessions,
        localCollisions,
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
        localOverlayDirty = false;
        peerDataDirty = false;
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
    if (!overlayOnly && topology.dynamicWatchersEnabled && !refreshingPaths) {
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
      const { sessions, collisions } = snapshotDuringBackoff();
      return { sessions, collisions };
    }
    return { sessions: [], collisions: [] };
  }

  function getTeamsCached({ force = false } = {}) {
    let localTeams = [];
    if (claudeAdapter) {
      const now = Date.now();
      if (!force && !teamsDirty && now - teamsCache.at < TEAMS_CACHE_TTL_MS) {
        localTeams = teamsCache.teams;
      } else {
        localTeams = claudeAdapter.getTeams();
        teamsCache.at = now;
        teamsCache.teams = localTeams;
        if (teamsDirty) cacheStampCounter++;
        teamsDirty = false;
      }
    }
    return peerSync ? peerSync.mergeTeams(localTeams) : localTeams;
  }

  function getLiveSessionsForPortrait() {
    const snapshot = collectSessionSnapshot({ reason: 'portrait' });
    if (snapshot && Array.isArray(snapshot.sessions)) return snapshot.sessions;
    if (sessionCollectionSnapshot) return snapshotDuringBackoff().sessions;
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
      let published = wsSend(socket, initialMessage) !== false;
      if (replacesBaseline) {
        // Every delta client shares this sequence. Peers need the new full state,
        // but not the requesting client's init/boot semantics.
        lastBroadcastScan = { scanning: isScanning, staleAt: snapshotStaleAt };
        if (hasPeers && wsBroadcast({ ...initialMessage, type: 'update' }, null, socket) !== false) published = true;
        if (providerSessionsDirty) {
          // Leave the event loop free to deliver the frame before the scan.
          nextSessionScanAt = Math.max(nextSessionScanAt, Date.now() + SESSION_SCAN_BACKOFF_MIN_MS);
          scheduleCoordinatedSessionWork({ broadcastReason: 'ws-refresh' });
        }
      }
      if (published) sessionResidency.acknowledgePublished(state.sessions);
      return published;
    } catch (err) {
      replySnapshotUnavailable(socket, err);
      return false;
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
      return snapshotDuringBackoff();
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
      if (wsBroadcast(payload, serializedDelta) !== false) sessionResidency.acknowledgePublished(payload.sessions);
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

  const topology = createWatchTopology({
    getClientCount, isShuttingDown, serverPerf, recordWatchFailureDetail, sampleLinuxWatcherCount,
    markProviderDataDirty, debouncedBroadcast, debouncedWatchRefresh,
  });

  function refreshWatchPaths(initialWatchPaths = null, { sessions = null } = {}) {
    let watchPaths = initialWatchPaths;
    if (!Array.isArray(watchPaths)) {
      let sessionSnapshot = Array.isArray(sessions) ? sessions : [];
      if (!Array.isArray(sessions) && topology.dynamicWatchersEnabled) {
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
    return topology.applyWatchPaths(watchPaths);
  }

  function onFirstWebSocketClient() {
    topology.enableDynamicWatchers();
    peerSync?.setActive(true);
    if (sessionCollectionSnapshot) {
      refreshWatchPaths(null, { sessions: sessionCollectionSnapshot.live });
      // Retained state is older than the watchers by design and its scan is
      // already queued, so the check follows that scan instead.
      watchGapCheckPending = providerSessionsDirty;
      if (!watchGapCheckPending) topology.closeInitialWatchGap(sessionCollectionSnapshot.startedAt);
    } else {
      topology.applyWatchPaths();
    }
  }

  function onLastWebSocketClient() {
    topology.onLastWebSocketClient();
    peerSync?.setActive(false);
  }

  function reconcileWatchTopology() {
    const now = Date.now();
    markProviderDataDirty({ kind: 'reconcile', reason: 'max-age-reconciliation' });
    // Without a client nothing broadcasts, so nothing else collects. Residency and
    // the day's spend still need to see a turn that ends while nobody watches.
    if (getClientCount() === 0) {
      const snapshot = safeCollect('idle session collection', () => collectSessionSnapshot({ reason: 'idle' }), null);
      if (!snapshot) scheduleCoordinatedSessionWork({ broadcastReason: 'idle' });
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
      const probeChanged = topology.runActiveWatchProbes();
      if (!providerSessionsDirty && claudeAdapter?.registryProcessChanged?.()) {
        markProviderDataDirty({ provider: 'claude', kind: 'metadata', reason: 'registry-process-exit' });
      }
      topology.runRecursiveWatchFallbackChecks();
      topology.scanActiveProjectGitState();
      const reconciliationDue = Date.now() - lastReconciliationAt >= WATCH_RECONCILIATION_INTERVAL_MS;
      if (reconciliationDue) reconcileWatchTopology();
      if (getClientCount() > 0) {
        broadcastUpdate({ reason: reconciliationDue ? 'reconciliation' : (probeChanged ? 'active-probe' : 'interval') });
      }
    }, BROADCAST_POLL_INTERVAL);
    console.log('[Watch] Started bounded 2-second active probe');
  }

  function getWatchPerf() {
    const { recursiveWatchFallbackDetails, cacheSizes } = topology.getWatchPerf();
    return {
      sessionResidency: sessionResidency.getDiagnostics(),
      recursiveWatchFallbackDetails,
      cacheStampCounter,
      lastBroadcastStamp,
      dynamicWatchersEnabled: topology.dynamicWatchersEnabled,
      lastReconciliationAt,
      cachedTeams: peerSync ? peerSync.mergeTeams(teamsCache.teams) : teamsCache.teams,
      broadcastSessions: lastBroadcastState?.sessions,
      cacheSizes,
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
    topology.cancelDynamicWatchRetirement();
    for (const timer of [hookOverlayBroadcastTimer, sessionScanTimer]) {
      if (timer) clearTimeout(timer);
    }
    clearInterval(watcherSchedulerTimer);
    lastOverlayBroadcastAt = -Infinity;
    lastOverlayBroadcastMs = 0;
    overlayReasons.clear();
    hookOverlayBroadcastTimer = null;
    sessionScanTimer = null;
    watcherSchedulerTimer = null;
  }

  function clearWatchers() {
    topology.clearWatchers();
    recentDirtyMarks.clear();
  }

  return {
    broadcastUpdate,
    buildRecoveryFrame,
    canonicalizeWatchDescriptors: topology.canonicalizeWatchDescriptors,
    clearWatchers,
    collectSessionsForClients,
    debouncedBroadcast,
    dirtyDescriptorForWatch: topology.dirtyDescriptorForWatch,
    getCachedTeams: () => (peerSync ? peerSync.mergeTeams(teamsCache.teams) : teamsCache.teams),
    getLiveSessionsForPortrait,
    getSessionScanStatus,
    getTeamsCached,
    getWatchFallbackSignature: topology.getWatchFallbackSignature,
    getWatchPerf,
    markProviderDataDirty,
    onFirstWebSocketClient,
    onLastWebSocketClient,
    onRecoveryPublished() {
      if (lastBroadcastState) sessionResidency.acknowledgePublished(lastBroadcastState.sessions);
    },
    printStartupStats,
    refreshWatchPaths,
    selectProbeDescriptors: topology.selectProbeDescriptors,
    selectWatchDescriptors: topology.selectWatchDescriptors,
    sendInitialData,
    sendUpgradeSnapshot,
    startFileWatcher,
    stopWatchTimers,
    watcherTopologySnapshot: topology.watcherTopologySnapshot,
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
