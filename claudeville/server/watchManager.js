const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const {
  getAllSessions, getCachedSessionsWithOverlays, getAllWatchPaths, getActiveProviders, getProviderHealth,
  invalidateSessionCaches, normalizeDirtyDescriptor, orchestratedThreadState,
} = require('../adapters');
const { pruneTailStates } = require('../adapters/shared');
const { compactGitEventsForWire, projectGitStateSignature } = require('../adapters/gitEvents');
const { SessionResidency } = require('../services/sessionResidency');
const { detectCollisions } = require('../services/workingSet');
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
const HOOK_OVERLAY_COALESCE_MS = 100;
const HOOK_OVERLAY_BURST_COUNT = 8;
const HOOK_OVERLAY_WINDOW_MS = 250;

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

  let hookOverlayBroadcastTimer = null;
  let hookOverlayDelayed = false;
  const recentOverlayTimes = [];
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
  const activeProjectGitState = new Map();
  const lastCanonicalActiveProjects = new Set();
  const recentDirtyMarks = new Map();
  const activeWatchers = new Map();
  const recursiveWatchFallbacks = new Map();
  const watchProbeSignatures = new Map();
  let latestWatchDescriptors = [];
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
    recentDirtyMarks.set(dirtyKey, { at: now, stamp: cacheStampCounter });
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

  function scheduleHookOverlayBroadcast(reason, urgent = false) {
    if (isShuttingDown()) return;
    const now = Date.now();
    recentOverlayTimes.push(now);
    if (recentOverlayTimes.length > HOOK_OVERLAY_BURST_COUNT) recentOverlayTimes.shift();
    const burst = !urgent && recentOverlayTimes.length === HOOK_OVERLAY_BURST_COUNT
      && now - recentOverlayTimes[0] < HOOK_OVERLAY_WINDOW_MS;
    overlayReasons.add(reason);
    // Keep the first deadline unless a quiet or urgent hook needs an earlier flush.
    if (hookOverlayBroadcastTimer) {
      if (burst || !hookOverlayDelayed) return;
      clearTimeout(hookOverlayBroadcastTimer);
    }
    hookOverlayDelayed = burst;
    hookOverlayBroadcastTimer = setTimeout(() => {
      hookOverlayBroadcastTimer = null;
      const reasons = [...overlayReasons].join(',');
      overlayReasons.clear();
      if (isShuttingDown()) return;
      broadcastUpdate({ overlayOnly: true, reason: reasons });
      // Hook delivery never consumes or postpones the pending transcript pass.
      if (providerSessionsDirty && getClientCount() > 0) {
        scheduleCoordinatedSessionWork({ broadcastReason: 'hook-transcript-follow-up' });
      }
    }, burst ? HOOK_OVERLAY_COALESCE_MS : 0);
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
      const snapshot = collectSessionSnapshot({ reason: reason || 'watch-refresh' });
      if (!snapshot || snapshot.generation !== sessionDirtyGeneration) {
        if (refresh) pendingWatchPathRefresh = true;
        if (reason) pendingBroadcastReason = reason;
        return;
      }
      if (refresh) refreshWatchPaths(null, { sessions: snapshot.live });
      if (reason && getClientCount() > 0) broadcastUpdate({ reason });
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

  function collectSessionSnapshot({ force = false, reason = 'collection' } = {}) {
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
      const sessions = sessionResidency.merge(live);
      const collisions = detectCollisions(sessions);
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
      const live = getCachedSessionsWithOverlays(ACTIVE_THRESHOLD_MS);
      if (live) {
        const sessions = sessionResidency.merge(live);
        // Keep the old generation and scan timing: the pending transcript pass
        // still owns those, even though hooks are visible immediately.
        sessionCollectionSnapshot = {
          ...sessionCollectionSnapshot,
          live,
          sessions,
          collisions: detectCollisions(sessions),
        };
      }
      return {
        sessions: sessionCollectionSnapshot.sessions,
        collisions: sessionCollectionSnapshot.collisions,
      };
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
    if (sessionCollectionSnapshot) {
      const overlaid = getCachedSessionsWithOverlays(ACTIVE_THRESHOLD_MS);
      if (Array.isArray(overlaid)) return sessionResidency.merge(overlaid);
      if (Array.isArray(sessionCollectionSnapshot.sessions)) return sessionCollectionSnapshot.sessions;
    }
    if (Array.isArray(lastBroadcastState?.sessions)) return lastBroadcastState.sessions;
    return [];
  }

  function getSessionScanStatus() {
    const scanning = sessionScanRunning
      || sessionCollectionSnapshot?.generation !== sessionDirtyGeneration;
    return { scanning, staleAt: scanning ? sessionSnapshotStaleAt : null };
  }

  function sendUpgradeSnapshot(socket, wasEmpty) {
    // The baseline froze when the last client left: collect again, not from cache.
    if (wasEmpty) markProviderDataDirty({ kind: 'reconcile', reason: 'first-websocket-client' });
    sendInitialData(socket, {
      scanning: wasEmpty || providerDataDirty || !lastBroadcastState,
      staleAt: wasEmpty ? Date.now() : null,
      forceFresh: wasEmpty,
    });
  }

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
      // same patch baseline. Three cases must instead collect inline and advance the
      // sequence:
      //   - a cold server with no snapshot, because the init frame is the client's
      //     first full state and must carry real sessions/teams/usage;
      //   - the first client after none, because the baseline stopped with the last; and
      //   - an explicit `resync`, where the client has lost its patch baseline and
      //     needs one that strictly supersedes the delta it failed on. Re-sending
      //     the current sequence would leave it unable to resume patching.
      // These passes are bounded (active transcripts only) and no longer the
      // multi-second scan that originally justified deferring them.
      let state = lastBroadcastState;
      let seq = broadcastSeq;
      let replacesBaseline = !state || forceFresh;
      let rejectedFreshSnapshot = false;
      if (replacesBaseline) {
        const previousSnapshot = sessionCollectionSnapshot;
        const clientSnapshot = collectSessionsForClients({
          force: true,
          reason: forceFresh ? 'ws-resync' : 'ws-init',
        });
        if (clientSnapshot.sessions.length === 0
          && (state?.sessions.length > 0 || previousSnapshot?.sessions.length > 0)) {
          // A failed/reentrant forced collect must not erase a known roster or
          // advance peers to an empty delta baseline.
          if (state?.sessions.length > 0) replacesBaseline = false;
          else {
            clientSnapshot.sessions = previousSnapshot.sessions;
            clientSnapshot.collisions = previousSnapshot.collisions;
          }
          rejectedFreshSnapshot = true;
          sessionCollectionSnapshot = previousSnapshot;
          providerSessionsDirty = true;
          providerDataDirty = true;
          lastBroadcastStamp = -1;
          sessionSnapshotStaleAt ??= Date.now();
        }
        if (replacesBaseline) {
          const compacted = compactGitEventsForWire(clientSnapshot.sessions);
          state = {
            ...compacted,
            collisions: clientSnapshot.collisions,
            teams: getTeamsCached({ force: true }),
            usage: usageQuota.fetchUsage(),
          };
          broadcastSeq++;
          seq = broadcastSeq;
          lastBroadcastState = state;
          lastBroadcastKeyedState = keyedBroadcastState(state);
          const serializedState = JSON.stringify(state);
          lastUnkeyedSignature = lastBroadcastKeyedState ? null : digestBroadcastState(serializedState);
          lastBroadcastStamp = rejectedFreshSnapshot ? -1 : cacheStampCounter;
          serverPerf.lastBroadcastStateBytes = Buffer.byteLength(serializedState);
        }
      }
      const isScanning = rejectedFreshSnapshot || (scanning === null
        ? sessionScanRunning || (replacesBaseline
          ? sessionCollectionSnapshot?.generation !== sessionDirtyGeneration
          : providerDataDirty)
        : scanning);
      const snapshotStaleAt = isScanning
        ? staleAt || sessionSnapshotStaleAt || serverPerf.lastDirty?.at || Date.now()
        : null;
      if (isScanning) {
        provisionalInitStaleAt = snapshotStaleAt;
      } else if (replacesBaseline) {
        provisionalInitStaleAt = null;
        lastDeltaSnapshotAt = Date.now();
        providerDataDirty = false;
      }
      const initialMessage = buildFullFrame(state, {
        type: 'init', server: SERVER_IDENTITY, seq, scanning: isScanning, staleAt: snapshotStaleAt,
      });
      wsSend(socket, initialMessage);
      if (replacesBaseline) {
        // Every delta client shares this sequence. Peers need the new full state,
        // but not the requesting client's init/boot semantics.
        lastBroadcastScan = { scanning: isScanning, staleAt: snapshotStaleAt };
        wsBroadcast({ ...initialMessage, type: 'update' }, null, socket);
      }
    } catch (err) {
      replySnapshotUnavailable(socket, err);
    }
  }

  // VB-8 — the reply to an init or resync whose fresh collection failed, so the
  // client never waits on a swallowed failure: the retained canonical baseline,
  // marked scanning so the client knows it may be stale (the next broadcast then
  // sends a full update), or an explicit `snapshot-error` when no baseline
  // exists yet.
  function replySnapshotUnavailable(socket, err) {
    console.warn('[WS] Snapshot for a client failed:', err?.message || err);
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
      const live = getCachedSessionsWithOverlays(ACTIVE_THRESHOLD_MS);
      if (!live) return null;
      const sessions = sessionResidency.merge(live);
      return { sessions, collisions: detectCollisions(sessions), generation: sessionDirtyGeneration };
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
        || (provisionalInitStaleAt !== null && !scan.scanning);
      if (!force && stampAtCollect === lastBroadcastStamp && !scanChanged) {
        if (!providerSessionsDirty) providerDataDirty = false;
        return;
      }

      const deltaStart = Date.now();
      const nextKeyedState = keyedBroadcastState(nextState);
      const patch = lastBroadcastKeyedState && nextKeyedState && !scanChanged
        ? createJsonPatch(lastBroadcastKeyedState, nextKeyedState)
        : null;
      stages.delta = Date.now() - deltaStart;

      const sigStart = Date.now();
      const serializedState = nextKeyedState ? null : JSON.stringify(nextState);
      const signature = nextKeyedState ? null : digestBroadcastState(serializedState);
      if (patch?.length === 0 || (!scanChanged && signature && signature === lastUnkeyedSignature)) {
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
        : serializeDelta(patch, fullBytes, broadcastSeq, timestamp);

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

  function scheduleWatchRetry(wp, key, attempt = 0) {
    if (activeWatchers.has(key)) return;
    if (watchRetryTimers.has(key)) return;
    if (!selectedWatchDescriptors.has(key)) return;

    const delay = Math.min(5000, 200 * Math.pow(2, attempt));
    const timer = setTimeout(() => {
      watchRetryTimers.delete(key);
      if (activeWatchers.has(key)) return;
      if (!selectedWatchDescriptors.has(key)) return;
      if (fs.existsSync(wp.path)) {
        refreshWatchPaths();
        if (activeWatchers.has(key)) return;
      }
      if (attempt < 7) scheduleWatchRetry(wp, key, attempt + 1);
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

  function dirtyDescriptorForWatch(wp, reason, filename = null) {
    const providers = descriptorProviders(wp);
    const sessionIds = Array.isArray(wp.sessionIds) ? wp.sessionIds : (wp.sessionId ? [wp.sessionId] : []);
    const projects = Array.isArray(wp.projects) ? wp.projects : (wp.project ? [wp.project] : []);
    const eventPath = descriptorEventPath(wp, filename);
    return {
      provider: providers.length === 1 ? providers[0] : null,
      path: eventPath,
      kind: descriptorDirtyKind(wp, eventPath),
      reason,
      sessionId: sessionIds.length === 1 ? sessionIds[0] : null,
      project: projects.length === 1 ? projects[0] : null,
    };
  }

  function markWatchDescriptorDirty(wp, reason, filename = null) {
    markProviderDataDirty(dirtyDescriptorForWatch(wp, reason, filename));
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

  function closeWatcherEntry(key) {
    const entry = activeWatchers.get(key);
    if (!entry) return;
    try { entry.watcher.close(); } catch { /* ignore */ }
    activeWatchers.delete(key);
  }

  function handleWatchEvent(key, eventType, filename) {
    const wp = activeWatchers.get(key)?.descriptor || selectedWatchDescriptors.get(key);
    if (!wp) return;
    const isRelevant = wp.type === 'directory' || eventType === 'change' || eventType === 'rename';
    if (!isRelevant) return;
    if (wp.type === 'directory' && !descriptorMatchesFilename(wp, filename)) return;

    if (wp.type === 'file' && eventType === 'rename') {
      closeWatcherEntry(key);
      debouncedWatchRefresh();
      scheduleWatchRetry(wp, key);
    }

    if (wp.type === 'directory' || eventType === 'rename') debouncedWatchRefresh();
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
          () => collectSessionSnapshot({ reason: 'watch-path-refresh' }),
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
      if (!fs.existsSync(wp.path)) {
        scheduleWatchRetry(wp, key);
        continue;
      }
      try {
        const watcher = fs.watch(wp.path, (eventType, filename) => handleWatchEvent(key, eventType, filename));
        watcher.on?.('error', (watchError) => {
          closeWatcherEntry(key);
          const err = watchError instanceof Error ? watchError : new Error('watcher emitted error');
          recordWatchFailure(wp, key, err, 'runtime');
          addWatchFallback(wp, key, err);
          scheduleWatchRetry(wp, key);
        });
        activeWatchers.set(key, { watcher, descriptor: wp });
        recursiveWatchFallbacks.delete(key);
        const retryTimer = watchRetryTimers.get(key);
        if (retryTimer) {
          clearTimeout(retryTimer);
          watchRetryTimers.delete(key);
        }
        added++;
      } catch (err) {
        recordWatchFailure(wp, key, err, 'setup');
        addWatchFallback(wp, key, err);
        scheduleWatchRetry(wp, key);
      }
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

    if (added > 0 || serverPerf.activeWatchPaths !== activeWatchers.size) {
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
    // Use the diagnostic TTL when the watcher set did not change.
    sampleLinuxWatcherCount(Date.now(), { force: added > 0 || removed > 0 });
    return true;
  }

  function watchProbeSignature(wp) {
    try {
      const stat = fs.statSync(wp.path);
      return `${stat.dev}:${stat.ino}:${Math.round(stat.mtimeMs)}:${stat.size}`;
    } catch {
      return 'missing';
    }
  }

  function runActiveWatchProbes() {
    if (getClientCount() === 0) return false;
    const probes = Array.from(activeProbeDescriptors.entries())
      .sort(([, a], [, b]) => a.priority - b.priority || b.activity - a.activity)
      .slice(0, WATCH_ACTIVE_PROBE_CAP);
    let changed = false;
    for (const [key, wp] of probes) {
      const signature = watchProbeSignature(wp);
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

  function onFirstWebSocketClient() {
    if (dynamicWatchRetireTimer) {
      clearTimeout(dynamicWatchRetireTimer);
      dynamicWatchRetireTimer = null;
    }
    if (dynamicWatchersEnabled) return;
    dynamicWatchersEnabled = true;
    if (sessionCollectionSnapshot) {
      refreshWatchPaths(null, { sessions: sessionCollectionSnapshot.live });
    } else {
      refreshWatchPaths(latestWatchDescriptors);
    }
    markProviderDataDirty({ kind: 'reconcile', reason: 'first-websocket-client' });
    debouncedWatchRefresh();
    debouncedBroadcast();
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
    recentOverlayTimes.length = 0;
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
